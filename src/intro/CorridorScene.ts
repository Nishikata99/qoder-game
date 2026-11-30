import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js'
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js'
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js'
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js'
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import type { SoundEngine } from '../audio/SoundEngine'
import { TextureFactory } from '../scene/TextureFactory'
import { isDocumentBackgrounded } from '../browserVisibility'
import corridorData from '../data/corridor.json'
import { CORRIDOR_TYPING_PACE, typingDurationMs } from '../narrative/dialogue'

// 紧张探索步速：10.4m / 11s ≈ 0.95m/s，sine 缓动峰值 ≈1.5m/s
const WALK_SECONDS = 11
const WALK_END_Z = -10.4
const OPEN_SECONDS = 1.1
const GLITCH_SECONDS = 1.2
/** 黑场：0.5s 压到全黑（reduced-motion 用整段慢压），然后停住等交棒 */
const BLACK_FADE_SECONDS = 0.5
const BLACK_SECONDS = 2.2

/** 尽头一次性剪影：第一次行走、第三句独白窗口内闪现，之后本会话不再出现 */
const SILHOUETTE_AT = 9.0
const SILHOUETTE_UNTIL = 9.26
const SILHOUETTE_SEEN_KEY = 'blood-ante.corridorSilhouetteSeen'

/** 剪影与主角等高 1.70m；画布人物占高 956/1024，据此反推卡面尺寸与贴地中心 */
const SILHOUETTE_HEIGHT = 1.7
const SILHOUETTE_PLANE_H = SILHOUETTE_HEIGHT * (1024 / 956)
const SILHOUETTE_PLANE_W = SILHOUETTE_PLANE_H / 2
const SILHOUETTE_CENTER_Y = SILHOUETTE_PLANE_H * (1002 / 1024 - 0.5)

/** 左门冲脸：门扇转满后停一拍，先露一小步，再 0.11s 正对镜头高速突进，最后 40% 交给黑场 */
const RUSH_HOLD_SECONDS = 0.12
const RUSH_REVEAL_AT = OPEN_SECONDS + RUSH_HOLD_SECONDS
const RUSH_REVEAL_SECONDS = 0.34
const RUSH_DASH_SECONDS = 0.11
/** 左门整段：开门 + 停一拍 + 露出 + 冲刺 + 收尾，比右门的 CRT 故障段长 */
const RUSH_GLITCH_SECONDS = RUSH_REVEAL_AT + RUSH_REVEAL_SECONDS + RUSH_DASH_SECONDS + 0.08

/** 冲脸尖叫：素材峰值在 0.09s，提前起播让炸点落在 0.11s 突进起手 */
const RUSH_SCARE_LEAD = 0.09
const RUSH_SCARE_AT = RUSH_REVEAL_AT + RUSH_REVEAL_SECONDS - RUSH_SCARE_LEAD
/** 尖叫 3.02s 收完（起播后 5.20s）再睁眼：左门黑场多停一拍 */
const RUSH_BLACK_EXTRA = 0.7
/** 冲刺时 2.5° 侧倾，仍正对镜头 */
const RUSH_TILT = 0.044
/** 糊脸瞬间的震屏时长 */
const RUSH_SHAKE_SECONDS = 0.22
/** 门中心到镜头脚下这条线上推进：选门后镜头已转向门，所以始终正对画面中心 */
const RUSH_DOOR_X = -0.85
const RUSH_DOOR_Z = -13.96
const RUSH_REVEAL_S = 0.12
const RUSH_END_S = 0.74

/** 门牌掉落：钉子松脱 → 自由落体 → 轻弹，落地后才启动开门 */
const PLATE_TIP_SECONDS = 0.16
const PLATE_FALL_SECONDS = 0.46
const PLATE_BOUNCE_SECONDS = 0.09
const PLATE_LAND_Y = 0.014

function silhouetteAlreadySeen(): boolean {
  try {
    return sessionStorage.getItem(SILHOUETTE_SEEN_KEY) === '1'
  } catch {
    // 无 sessionStorage（隐私模式）时宁可不播，避免每次进走廊都跳同一处
    return true
  }
}

function markSilhouetteSeen(): void {
  try {
    sessionStorage.setItem(SILHOUETTE_SEEN_KEY, '1')
  } catch {
    // 忽略：本次仍按已播处理（内存标志），不重复打扰
  }
}

const CorridorCrtShader = {
  uniforms: {
    tDiffuse: { value: null },
    time: { value: 0 },
    glitch: { value: 0 },
    blackout: { value: 0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float time;
    uniform float glitch;
    uniform float blackout;
    varying vec2 vUv;
    float rand(vec2 co) {
      return fract(sin(dot(co, vec2(12.9898, 78.233))) * 43758.5453);
    }
    void main() {
      vec2 uv = vUv;
      float tear = step(0.995 - glitch * 0.08, rand(vec2(floor(uv.y * 90.0), floor(time * 17.0))));
      uv.x += tear * (rand(vec2(time, uv.y)) - 0.5) * 0.12 * glitch;
      float ab = 0.0015 + glitch * 0.008;
      vec3 col;
      col.r = texture2D(tDiffuse, uv + vec2(ab, 0.0)).r;
      col.g = texture2D(tDiffuse, uv).g;
      col.b = texture2D(tDiffuse, uv - vec2(ab, 0.0)).b;
      float scan = 1.0 - (0.5 + 0.5 * sin(uv.y * 900.0)) * (0.08 + glitch * 0.35);
      col *= scan;
      col += (rand(uv * (time + 0.01)) - 0.5) * (0.02 + glitch * 0.12);
      float vig = smoothstep(0.95, 0.35, distance(uv, vec2(0.5)));
      col *= mix(0.35, 1.0, vig);
      col = mix(col, vec3(0.0), blackout);
      gl_FragColor = vec4(col, 1.0);
    }
  `,
}

type Phase = 'loading' | 'ready' | 'walk' | 'choose' | 'plate' | 'glitch' | 'black' | 'done'

interface CorridorCallbacks {
  readonly onReady: () => void
  readonly onLoadError: (message: string | null) => void
  readonly onDoorPhase: () => void
  readonly onComplete: () => void
  /** 行走途中的独白字幕：text 为 null 表示到点收起 */
  readonly onWalkLine: (text: string | null) => void
  /** ready 阶段点击画面：开始行走（组件负责解锁音频、启动引擎） */
  readonly onRequestStart: () => void
  /** 音频解锁完成、行走正式开始 */
  readonly onWalkStart: () => void
  /** 鼠标停在门上 / 移开 */
  readonly onDoorHover: (side: 'L' | 'R' | null) => void
  /** 左门：新开一局（清掉旧存档） */
  readonly onNewRun: () => void
  /** 右门（有存档时）：直接续玩 */
  readonly onResume: () => void
  /** 门已选定：收起选门提示 */
  readonly onDoorChosen: () => void
}

/** 行走字幕时间表（秒，相对 beginWalk）：血契动机 → 21 袋底注 → 临近双门。文案在 src/data/corridor.json */
export const WALK_LINES: ReadonlyArray<{ at: number; end: number; text: string; sfx?: 'paperRustle' | 'lowThump' }> =
  corridorData.walk as ReadonlyArray<{ at: number; end: number; text: string; sfx?: 'paperRustle' | 'lowThump' }>

const WALK_LINE_MIN_HOLD = 1.2
/** 11s 切敲门阶段，字幕必须提前收尾 */
const WALK_LINE_CLOSE_CAP = 10.9

/** 实际收起时刻：打完后再停留 1.2s，且不早于 JSON 的 end；封顶 10.9s */
export function corridorLineCloseAt(line: { at: number; end: number; text: string }): number {
  const typing = typingDurationMs(line.text, CORRIDOR_TYPING_PACE) / 1000
  return Math.min(WALK_LINE_CLOSE_CAP, Math.max(line.end, line.at + typing + WALK_LINE_MIN_HOLD))
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
}

function easeInOutSine(t: number): number {
  return -(Math.cos(Math.PI * t) - 1) / 2
}

/** 道具积木：在局部坐标摆一块盒子再合批，最终只占一个 draw call */
function propBox(
  w: number,
  h: number,
  d: number,
  x: number,
  y: number,
  z: number,
  rx = 0,
  ry = 0,
  rz = 0,
): THREE.BufferGeometry {
  const geo = new THREE.BoxGeometry(w, h, d)
  geo.applyMatrix4(new THREE.Matrix4().compose(
    new THREE.Vector3(x, y, z),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz)),
    new THREE.Vector3(1, 1, 1),
  ))
  return geo
}

function propTransform(
  geo: THREE.BufferGeometry,
  x: number,
  y: number,
  z: number,
  rx = 0,
  ry = 0,
  rz = 0,
): THREE.BufferGeometry {
  geo.applyMatrix4(new THREE.Matrix4().compose(
    new THREE.Vector3(x, y, z),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz)),
    new THREE.Vector3(1, 1, 1),
  ))
  return geo
}

/** 梦核走廊序章：独立 Three 场景，左门 CRT 故障黑场后回调，交由 App 接进入场导演层 */
export class CorridorScene {
  private readonly canvas: HTMLCanvasElement
  private readonly sound: SoundEngine
  private readonly callbacks: CorridorCallbacks
  private readonly renderer: THREE.WebGLRenderer
  private readonly textures = new TextureFactory()
  private dust: THREE.Points | null = null
  private bulbMat: THREE.MeshStandardMaterial | null = null
  private readonly wallLamp = new THREE.PointLight(0xffa45c, 8.0, 5.5, 2)
  private readonly emergencyLamp = new THREE.PointLight(0x86b6c4, 2.6, 4.5, 2)
  private readonly doorLamp = new THREE.PointLight(0xffb066, 2.0, 3.6, 2)
  private dressing: THREE.Group | null = null
  private fixturesBuilt = false
  private floorDressed = false
  private propsBuilt = false
  private readyAt = 0
  private readonly scene = new THREE.Scene()
  private readonly camera: THREE.PerspectiveCamera
  private readonly composer: EffectComposer
  private readonly crtPass: ShaderPass
  private readonly lamp = new THREE.PointLight(0xff9e52, 20, 14, 2)
  private readonly resizeObserver: ResizeObserver
  private doorPivotL: THREE.Object3D | null = null
  private doorPivotR: THREE.Object3D | null = null
  private resumeAfterOpen = false
  private phase: Phase = 'loading'
  private phaseTime = 0
  private elapsed = 0
  private lastTs: number | null = null
  private rafId: number | null = null
  private loadToken = 0
  private loadAttempt = 0
  private loadTimer: number | null = null
  private retryTimer: number | null = null
  private disposed = false
  private jitterY = 0
  private gazeX = 0
  private gazeY = 1.5
  private openFrom = 0
  private walkLineIndex = 0
  private walkLineOpen = false
  private walkLineCloseTimes: number[] = []
  private readonly resumeLevel: number | null
  private readonly raycaster = new THREE.Raycaster()
  private readonly pointer = new THREE.Vector2()
  private doorPlateL: THREE.Group | null = null
  private doorPlateR: THREE.Group | null = null
  private doorPlateFaceL: THREE.Mesh | null = null
  private doorPlateFaceR: THREE.Mesh | null = null
  private plateFall: { side: 'L' | 'R'; startY: number; baseRotZ: number; landed: boolean } | null = null
  private plateShakeUntil = 0
  private plateDropped: 'L' | 'R' | null = null
  private readonly reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  private hoverDoor: 'L' | 'R' | null = null
  private startRequested = false
  private readonly plateTextures: THREE.Texture[] = []
  private silhouette: THREE.Mesh | null = null
  private silhouetteTexture: THREE.Texture | null = null
  private silhouetteEnabled = false
  private silhouetteMarked = false
  private silhouetteRush: THREE.Mesh | null = null
  private rushMaterial: THREE.MeshBasicMaterial | null = null
  private rushShakeUntil = 0
  private rushShaken = false
  private rushScarePlayed = false
  /** 选门后视线转向所选门中心 */
  private doorFocusX = 0

  constructor(
    canvas: HTMLCanvasElement,
    sound: SoundEngine,
    callbacks: CorridorCallbacks,
    resumeLevel: number | null = null,
  ) {
    this.canvas = canvas
    this.sound = sound
    this.callbacks = callbacks
    this.resumeLevel = resumeLevel
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' })
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5))
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping
    this.renderer.toneMappingExposure = 1.3
    this.renderer.shadowMap.enabled = true
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap
    this.camera = new THREE.PerspectiveCamera(58, 1, 0.05, 40)
    this.camera.position.set(0, 1.6, 0)
    this.scene.fog = new THREE.FogExp2(0x030504, 0.085)
    this.scene.add(new THREE.HemisphereLight(0x1a2018, 0x05060a, 0.26))
    this.lamp.position.set(0, 2.45, -12)
    this.lamp.castShadow = true
    this.lamp.shadow.mapSize.set(512, 512)
    this.lamp.shadow.bias = -0.002
    this.scene.add(this.lamp)
    const fill = new THREE.PointLight(0x5a728f, 2.6, 12, 2)
    fill.position.set(0, 2.4, -1)
    this.scene.add(fill)
    // 左右墙面各一盏（暖壁灯 / 冷应急灯）+ 门楣小灯，构建明暗节奏；只有吊灯投影
    this.wallLamp.position.set(-1.1, 2.0, -3.2)
    this.emergencyLamp.position.set(1.0, 2.02, -6.8)
    this.doorLamp.position.set(0, 2.3, -13.5)
    this.scene.add(this.wallLamp, this.emergencyLamp, this.doorLamp)
    this.composer = new EffectComposer(this.renderer)
    this.composer.addPass(new RenderPass(this.scene, this.camera))
    this.crtPass = new ShaderPass(CorridorCrtShader)
    this.composer.addPass(this.crtPass)
    this.composer.addPass(new OutputPass())
    this.resizeObserver = new ResizeObserver(() => this.resize())
    this.resizeObserver.observe(canvas)
    canvas.addEventListener('pointermove', this.handlePointerMove)
    canvas.addEventListener('pointerup', this.handlePointerUp)
    this.resize()
  }

  start(): void {
    this.rafId = requestAnimationFrame(this.tick)
    void this.load()
  }

  retry(): void {
    if (this.disposed) return
    this.loadAttempt = 0
    void this.load()
  }

  private async load(): Promise<void> {
    if (this.disposed) return
    const token = ++this.loadToken
    this.phase = 'loading'
    this.callbacks.onLoadError(null)
    const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder)
    const request = loader.loadAsync(`${import.meta.env.BASE_URL}models/corridor.glb`)
    const timeout = new Promise<never>((_, reject) => {
      this.loadTimer = window.setTimeout(() => reject(new Error('走廊模型加载超时')), 12_000)
    })
    try {
      const gltf = await Promise.race([request, timeout])
      if (token !== this.loadToken || this.disposed) {
        this.disposeObject(gltf.scene)
        return
      }
      this.scene.add(gltf.scene)
      this.doorPivotL = gltf.scene.getObjectByName('DoorPivotL') ?? null
      this.doorPivotR = gltf.scene.getObjectByName('DoorPivotR') ?? null
      this.retexture(gltf.scene)
      const bulb = gltf.scene.getObjectByName('LampBulb')
      if (bulb instanceof THREE.Mesh && bulb.material instanceof THREE.MeshStandardMaterial) {
        this.bulbMat = bulb.material
      }
      this.buildAtmosphere()
      this.buildDoorPlates()
      this.buildSealedDoor()
      this.buildSilhouette()
      this.phase = 'ready'
      this.readyAt = this.elapsed
      this.callbacks.onReady()
    } catch {
      if (token !== this.loadToken || this.disposed) return
      this.loadAttempt += 1
      if (this.loadAttempt < 3) {
        this.retryTimer = window.setTimeout(() => {
          this.retryTimer = null
          void this.load()
        }, 1000)
      } else {
        this.callbacks.onLoadError(corridorData.loadError)
      }
    } finally {
      if (this.loadTimer !== null) {
        window.clearTimeout(this.loadTimer)
        this.loadTimer = null
      }
    }
  }

  /** 「开始」点击后才起走：音频已在 App 解锁，此时才开底噪 */
  beginWalk(): void {
    if (this.phase !== 'ready') return
    this.setHover(null)
    this.canvas.style.cursor = ''
    this.sound.startCorridorDrone()
    this.silhouetteEnabled = !silhouetteAlreadySeen()
    this.silhouetteMarked = false
    this.phase = 'walk'
    this.phaseTime = 0
    this.walkLineIndex = 0
    this.walkLineOpen = false
    this.walkLineCloseTimes = WALK_LINES.map(corridorLineCloseAt)
    this.callbacks.onWalkStart()
  }

  /** 长按跳过行走段：落到双门选择，保留玩家对新局/续档的决定。 */
  skip(): void {
    if (this.disposed || this.phase !== 'walk') return
    this.phase = 'choose'
    this.phaseTime = 0
    this.camera.position.set(0, 1.6, WALK_END_Z)
    this.gazeX = 0
    this.gazeY = 1.5
    this.camera.lookAt(0, 1.5, -14)
    this.callbacks.onWalkLine(null)
    this.callbacks.onDoorPhase()
  }

  /** 左门 = 新开一局（沿用 CRT 故障开场），右门 = 有存档才可续玩，否则封死 */
  chooseDoor(side: 'L' | 'R'): void {
    if (this.phase !== 'choose') return
    // 封死的门不响应：保留悬停提示，让玩家看清它进不去
    if (side === 'R' && this.resumeLevel === null) return
    this.setHover(null)
    this.callbacks.onDoorChosen()
    // 选门后视线转向所选门，门里出来的人才是正对镜头
    this.doorFocusX = side === 'L' ? RUSH_DOOR_X : 0.85
    const plate = side === 'L' ? this.doorPlateL : this.doorPlateR
    if (!plate) {
      this.beginDoorOpen(side)
      return
    }
    // 牌子先松脱掉落，落地后才轮到门
    this.plateFall = { side, startY: plate.position.y, baseRotZ: plate.rotation.z, landed: false }
    this.plateShakeUntil = 0
    this.phase = 'plate'
    this.phaseTime = 0
  }

  /** 牌落地后的原开门序列：门扇转开 1.1s + CRT 故障 */
  private beginDoorOpen(side: 'L' | 'R'): void {
    if (side === 'R') {
      this.resumeAfterOpen = true
      this.openFrom = this.doorPivotR?.rotation.y ?? 0
      this.phase = 'glitch'
      this.phaseTime = 0
      this.sound.playIntroDoor()
      this.sound.playTinnitus()
      this.sound.setCorridorDroneLevel(3.2, 0.6)
      return
    }
    this.callbacks.onNewRun()
    this.openFrom = this.doorPivotL?.rotation.y ?? 0
    this.phase = 'glitch'
    this.phaseTime = 0
    this.sound.playIntroDoor()
    this.sound.playTinnitus()
    this.sound.setCorridorDroneLevel(3.2, 0.6)
  }

  /** 选门/起步全部落在场景里：点画面起步；选门阶段点左门开新局，有存档时点右门续玩 */
  private pickTarget(event: PointerEvent): 'L' | 'R' | null {
    if (this.phase !== 'choose') return null
    const rect = this.canvas.getBoundingClientRect()
    if (rect.width === 0 || rect.height === 0) return null
    this.pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1
    this.pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1
    this.raycaster.setFromCamera(this.pointer, this.camera)
    let best: 'L' | 'R' | null = null
    let bestDistance = Infinity
    const targets: Array<readonly ['L' | 'R', THREE.Object3D | null]> = [
      ['L', this.doorPivotL],
      ['L', this.doorPlateL],
      ['R', this.doorPivotR],
      ['R', this.doorPlateR],
    ]
    for (const [side, object] of targets) {
      if (!object) continue
      const hit = this.raycaster.intersectObject(object, true)[0]
      if (hit && hit.distance < bestDistance) {
        best = side
        bestDistance = hit.distance
      }
    }
    return best
  }

  private setHover(door: 'L' | 'R' | null): void {
    if (door !== this.hoverDoor) {
      this.hoverDoor = door
      this.callbacks.onDoorHover(door)
    }
    this.refreshPlateGlow()
    const actionable = door === 'L' || (door === 'R' && this.resumeLevel !== null)
    this.canvas.style.cursor = actionable ? 'pointer' : this.phase === 'ready' ? 'pointer' : ''
  }

  private refreshPlateGlow(): void {
    const apply = (mesh: THREE.Mesh | null, active: boolean, base: number): void => {
      const material = mesh?.material
      if (material instanceof THREE.MeshBasicMaterial) material.color.setHex(active ? 0xffdfae : base)
    }
    apply(this.doorPlateFaceL, this.hoverDoor === 'L', 0xc9bda0)
    apply(this.doorPlateFaceR, this.hoverDoor === 'R' && this.resumeLevel !== null, 0xc9bda0)
  }

  private readonly handlePointerMove = (event: PointerEvent): void => {
    if (this.phase === 'ready') {
      this.setHover(null)
      return
    }
    if (this.phase === 'choose') {
      this.setHover(this.pickTarget(event))
      return
    }
    if (this.hoverDoor) this.setHover(null)
  }

  private readonly handlePointerUp = (event: PointerEvent): void => {
    if (this.phase === 'ready') {
      if (this.startRequested) return
      this.startRequested = true
      this.callbacks.onRequestStart()
      return
    }
    if (this.phase === 'choose') {
      const hit = this.pickTarget(event)
      if (hit) this.chooseDoor(hit)
    }
  }

  /** 门楣铜牌：左门写新局入口，右门按存档有无写「继续」或封条 */
  private buildDoorPlates(): void {
    const p = corridorData.plates
    const left = this.makeDoorPlate(p.leftLabel, p.leftTitle, -0.85, 76)
    if (left) {
      this.doorPlateL = left.group
      this.doorPlateFaceL = left.face
      this.addPlateNail('L', left.group.position.x)
    }
    const right = this.resumeLevel !== null
      ? this.makeDoorPlate(p.rightLabel, p.rightResume.replace('{n}', String(this.resumeLevel)), 0.85, 56, 0.64)
      : this.makeSealedPlate(0.85)
    if (right) {
      this.doorPlateR = right.group
      this.doorPlateFaceR = right.face
      this.addPlateNail('R', right.group.position.x)
    }
  }

  /** 钉子留在门扇上：牌掉之后它会随门转开 */
  private addPlateNail(side: 'L' | 'R', worldX: number): void {
    const pivot = side === 'L' ? this.doorPivotL : this.doorPivotR
    if (!pivot) return
    const nail = new THREE.Mesh(
      new THREE.CylinderGeometry(0.011, 0.011, 0.022, 8),
      new THREE.MeshStandardMaterial({ map: this.textures.get('corridor-rust'), roughness: 0.5, metalness: 0.6 }),
    )
    nail.rotation.x = Math.PI / 2
    pivot.updateWorldMatrix(true, false)
    nail.position.copy(pivot.worldToLocal(new THREE.Vector3(worldX, 2.128, -13.845)))
    pivot.add(nail)
  }

  private makeDoorPlate(
    label: string,
    name: string,
    x: number,
    mainSize = 92,
    width = 0.54,
  ): { group: THREE.Group; face: THREE.Mesh } | null {
    const canvas = document.createElement('canvas')
    canvas.width = 512
    canvas.height = 232
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    const bg = ctx.createLinearGradient(0, 0, 0, canvas.height)
    bg.addColorStop(0, '#1b130c')
    bg.addColorStop(1, '#0d0906')
    ctx.fillStyle = bg
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.strokeStyle = '#8c652f'
    ctx.lineWidth = 8
    ctx.strokeRect(8, 8, canvas.width - 16, canvas.height - 16)
    ctx.strokeStyle = 'rgba(140,101,47,0.4)'
    ctx.lineWidth = 2
    ctx.strokeRect(24, 24, canvas.width - 48, canvas.height - 48)
    ctx.textAlign = 'center'
    ctx.fillStyle = '#b9894f'
    ctx.font = '600 30px "SimSun", "Songti SC", serif'
    ctx.fillText(label, canvas.width / 2, 72)
    ctx.fillStyle = '#ecd9ae'
    ctx.font = `600 ${mainSize}px "SimSun", "Songti SC", serif`
    ctx.fillText(name, canvas.width / 2, 178)
    const created = this.makePlateMesh(canvas, width, 0.245, 0.055)
    if (!created) return null
    // 组原点在偏心钉上，牌面从钉下悬垂，摆动才是绕钉子转
    created.group.position.set(x + 0.055, 2.128, -13.86)
    this.scene.add(created.group)
    return created
  }

  /** 封死门牌：旧门牌被涂掉，压上红漆「封」 */
  private makeSealedPlate(x: number): { group: THREE.Group; face: THREE.Mesh } | null {
    const canvas = document.createElement('canvas')
    canvas.width = 512
    canvas.height = 232
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    const bg = ctx.createLinearGradient(0, 0, 0, canvas.height)
    bg.addColorStop(0, '#161009')
    bg.addColorStop(1, '#0b0805')
    ctx.fillStyle = bg
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.strokeStyle = 'rgba(118,88,52,0.45)'
    ctx.lineWidth = 6
    ctx.strokeRect(8, 8, canvas.width - 16, canvas.height - 16)
    // 涂改痕迹
    ctx.strokeStyle = 'rgba(190,170,140,0.07)'
    ctx.lineWidth = 10
    for (let i = 0; i < 6; i += 1) {
      ctx.beginPath()
      ctx.moveTo(30 + i * 18, 40 + i * 26)
      ctx.lineTo(470 - i * 24, 60 + i * 24)
      ctx.stroke()
    }
    ctx.textAlign = 'center'
    ctx.fillStyle = 'rgba(150,110,70,0.5)'
    ctx.font = '600 30px "SimSun", "Songti SC", serif'
    ctx.fillText(corridorData.plates.sealedLabel, canvas.width / 2, 72)
    ctx.fillStyle = '#93372a'
    ctx.font = '700 128px "SimSun", "Songti SC", serif'
    ctx.fillText(corridorData.plates.sealedStamp, canvas.width / 2, 194)
    const created = this.makePlateMesh(canvas, 0.54, 0.245, 0.05)
    if (!created) return null
    created.group.position.set(x + 0.05, 2.128, -13.86)
    this.scene.add(created.group)
    return created
  }

  /** 无存档：右门钉板 + X 封条 + 铁链挂锁；有存档时直接跳过 */
  private buildSealedDoor(): void {
    if (this.resumeLevel !== null || !this.doorPivotR) return
    const box = new THREE.Box3().setFromObject(this.doorPivotR)
    const center = box.getCenter(new THREE.Vector3())
    const width = Math.max(0.6, box.max.x - box.min.x)
    const height = Math.max(1.2, box.max.y - box.min.y)
    const frontZ = box.max.z + 0.02
    const boardMat = new THREE.MeshStandardMaterial({ color: 0x46351f, roughness: 0.93, metalness: 0.02 })
    const ironMat = new THREE.MeshStandardMaterial({ color: 0x4b423a, roughness: 0.45, metalness: 0.72 })
    // 两块板各占一条门面对角线：横跨近满门宽、上下探到框沿，才读得出「钉死」
    const spanX = width * 1.02
    const spanY = height * 0.92
    const boardLength = Math.hypot(spanX, spanY)
    const boardAngle = Math.atan2(spanY, spanX)
    const boardGeo = new THREE.BoxGeometry(boardLength, 0.15, 0.05)
    for (const sign of [1, -1] as const) {
      const board = new THREE.Mesh(boardGeo, boardMat)
      board.position.set(center.x, center.y + 0.02, frontZ + 0.025)
      board.rotation.z = sign * boardAngle
      board.castShadow = true
      board.receiveShadow = true
      this.scene.add(board)
    }
    const linkGeo = new THREE.TorusGeometry(0.036, 0.009, 6, 10)
    for (let i = 0; i < 13; i += 1) {
      const t = i / 12
      const link = new THREE.Mesh(linkGeo, ironMat)
      link.position.set(
        center.x - width * 0.43 + t * width * 0.86,
        center.y - 0.1 - Math.sin(t * Math.PI) * 0.075,
        frontZ + 0.06,
      )
      link.rotation.z = i % 2 === 0 ? 0.5 : -0.5
      this.scene.add(link)
    }
    const lock = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.13, 0.045), ironMat)
    lock.position.set(center.x, center.y - 0.26, frontZ + 0.08)
    lock.castShadow = true
    this.scene.add(lock)
    const nailGeo = new THREE.SphereGeometry(0.02, 6, 6)
    const cos = Math.cos(boardAngle)
    const sin = Math.sin(boardAngle)
    const half = boardLength / 2 - 0.08
    // 每块斜板的两端各补一颗钉：板轴方向是 (±cos, ±sin)，斜向符号随板翻转
    for (const slope of [1, -1] as const) {
      for (const end of [1, -1] as const) {
        const nail = new THREE.Mesh(nailGeo, ironMat)
        nail.position.set(center.x + end * half * cos, center.y + 0.02 + end * half * sin * slope, frontZ + 0.055)
        this.scene.add(nail)
      }
    }
  }

  /**
   * 小棠剪影：手绘 CanvasTexture 黑卡（7.6 头身女性比例），立在双门缝前。
   * 只在第一次行走的独白窗口里可见，靠身后亮墙形成负形；不参与光照与投影。
   */
  private buildSilhouette(): void {
    const canvas = document.createElement('canvas')
    canvas.width = 1024
    canvas.height = 2048
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.scale(2, 2)

    // 坐标基于 512×1024：头顶 46，脚底 1002，头高约 127（7.5 头身）
    const paths: Path2D[] = []
    const add = (build: (p: Path2D) => void): void => {
      const path = new Path2D()
      build(path)
      paths.push(path)
    }

    // 及肩长发（略宽于头骨，发梢带波浪）
    add((p) => {
      p.moveTo(256, 46)
      p.bezierCurveTo(212, 46, 196, 76, 194, 112)
      p.bezierCurveTo(192, 152, 198, 206, 204, 244)
      p.bezierCurveTo(208, 262, 218, 272, 230, 276)
      p.quadraticCurveTo(240, 268, 246, 280)
      p.quadraticCurveTo(254, 266, 262, 280)
      p.quadraticCurveTo(270, 267, 278, 278)
      p.quadraticCurveTo(286, 266, 292, 272)
      p.bezierCurveTo(302, 266, 308, 256, 310, 242)
      p.bezierCurveTo(316, 204, 320, 152, 318, 112)
      p.bezierCurveTo(316, 76, 300, 46, 256, 46)
    })
    // 头部（颅顶到下巴 127px，宽 84px）
    add((p) => {
      p.moveTo(256, 179)
      p.bezierCurveTo(238, 177, 222, 164, 216, 148)
      p.bezierCurveTo(209, 128, 210, 106, 217, 90)
      p.bezierCurveTo(225, 66, 240, 52, 256, 52)
      p.bezierCurveTo(272, 52, 287, 66, 295, 90)
      p.bezierCurveTo(302, 106, 303, 128, 296, 148)
      p.bezierCurveTo(290, 164, 274, 177, 256, 179)
    })
    // 颈
    add((p) => {
      p.moveTo(240, 170)
      p.lineTo(272, 170)
      p.lineTo(276, 212)
      p.lineTo(236, 212)
      p.closePath()
    })
    // 躯干 + 及膝连衣裙（肩 176、腰 120、下摆 232 宽）
    add((p) => {
      p.moveTo(236, 200)
      p.bezierCurveTo(208, 203, 178, 211, 158, 228)
      p.bezierCurveTo(148, 236, 144, 247, 147, 260)
      p.bezierCurveTo(156, 288, 182, 320, 196, 352)
      p.bezierCurveTo(186, 380, 176, 404, 172, 430)
      p.bezierCurveTo(158, 490, 150, 600, 140, 698)
      p.lineTo(372, 698)
      p.bezierCurveTo(362, 600, 354, 490, 340, 430)
      p.bezierCurveTo(336, 404, 326, 380, 316, 352)
      p.bezierCurveTo(330, 320, 356, 288, 365, 260)
      p.bezierCurveTo(368, 247, 364, 236, 354, 228)
      p.bezierCurveTo(334, 211, 304, 203, 276, 200)
      p.closePath()
    })
    // 手臂（贴体下垂，肘部与躯干留缝）
    add((p) => {
      p.moveTo(146, 238)
      p.bezierCurveTo(155, 304, 162, 354, 166, 402)
      p.bezierCurveTo(168, 444, 172, 488, 175, 518)
      p.lineTo(193, 520)
      p.bezierCurveTo(191, 488, 187, 444, 185, 402)
      p.bezierCurveTo(181, 354, 178, 304, 170, 238)
      p.closePath()
    })
    add((p) => {
      p.moveTo(366, 238)
      p.bezierCurveTo(357, 304, 350, 354, 346, 402)
      p.bezierCurveTo(344, 444, 340, 488, 337, 518)
      p.lineTo(319, 520)
      p.bezierCurveTo(321, 488, 325, 444, 327, 402)
      p.bezierCurveTo(331, 354, 334, 304, 342, 238)
      p.closePath()
    })
    // 小腿（膝以下，膝间距约 4cm）
    add((p) => {
      p.moveTo(200, 694)
      p.bezierCurveTo(199, 724, 205, 752, 209, 786)
      p.bezierCurveTo(205, 792, 204, 800, 205, 812)
      p.bezierCurveTo(208, 860, 210, 908, 210, 964)
      p.lineTo(236, 964)
      p.bezierCurveTo(238, 908, 239, 860, 240, 812)
      p.bezierCurveTo(241, 800, 242, 792, 240, 786)
      p.bezierCurveTo(244, 752, 251, 724, 252, 694)
      p.closePath()
    })
    add((p) => {
      p.moveTo(312, 694)
      p.bezierCurveTo(313, 724, 307, 752, 303, 786)
      p.bezierCurveTo(307, 792, 308, 800, 307, 812)
      p.bezierCurveTo(304, 860, 302, 908, 302, 964)
      p.lineTo(276, 964)
      p.bezierCurveTo(274, 908, 273, 860, 272, 812)
      p.bezierCurveTo(271, 800, 270, 792, 272, 786)
      p.bezierCurveTo(268, 752, 261, 724, 260, 694)
      p.closePath()
    })
    // 双脚（正面小三角，脚尖略外八）
    add((p) => {
      p.moveTo(210, 962)
      p.lineTo(236, 962)
      p.lineTo(244, 1002)
      p.lineTo(204, 1002)
      p.closePath()
    })
    add((p) => {
      p.moveTo(302, 962)
      p.lineTo(276, 962)
      p.lineTo(268, 1002)
      p.lineTo(308, 1002)
      p.closePath()
    })

    ctx.fillStyle = '#050403'
    // 先做一层 1.2px 羽化边缘，避免 CRT 扫描线下出现硬锯齿；再叠一层实心
    ctx.filter = 'blur(1.2px)'
    for (const path of paths) ctx.fill(path)
    ctx.filter = 'none'
    for (const path of paths) ctx.fill(path)

    // 飞散发丝：细线，只画在线条层
    const strands: ReadonlyArray<readonly [number, number, number, number, number, number]> = [
      [200, 128, 184, 156, 192, 198],
      [198, 206, 186, 228, 198, 252],
      [314, 132, 330, 162, 320, 202],
      [316, 204, 328, 226, 316, 250],
    ]
    ctx.strokeStyle = '#050403'
    ctx.lineWidth = 2
    ctx.lineCap = 'round'
    const strokeStrands = (): void => {
      for (const [x1, y1, cx, cy, x2, y2] of strands) {
        ctx.beginPath()
        ctx.moveTo(x1, y1)
        ctx.quadraticCurveTo(cx, cy, x2, y2)
        ctx.stroke()
      }
    }
    ctx.filter = 'blur(0.8px)'
    strokeStrands()
    ctx.filter = 'none'
    strokeStrands()

    const texture = new THREE.CanvasTexture(canvas)
    texture.colorSpace = THREE.SRGBColorSpace
    texture.anisotropy = 4
    this.silhouetteTexture = texture
    const material = new THREE.MeshBasicMaterial({
      map: texture,
      transparent: true,
      depthWrite: false,
      toneMapped: false,
      fog: false,
    })
    // 画布人物高 956/1024，卡面按 1.70m 反推，脚底（1002/1024）贴地
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(SILHOUETTE_PLANE_W, SILHOUETTE_PLANE_H), material)
    // 画在体积光锥之后，否则加色光锥会把她提亮成灰影
    mesh.renderOrder = 1
    mesh.position.set(0, SILHOUETTE_CENTER_Y, -13.6)
    mesh.visible = false
    this.silhouette = mesh
    this.scene.add(mesh)

    // 冲脸共用同一张贴图；单独克隆一份材质，出场时淡入，避免凭空出现
    const rushMaterial = material.clone()
    rushMaterial.opacity = 0
    this.rushMaterial = rushMaterial
    const rush = new THREE.Mesh(new THREE.PlaneGeometry(SILHOUETTE_PLANE_W, SILHOUETTE_PLANE_H), rushMaterial)
    rush.renderOrder = 1
    rush.position.set(-0.7, SILHOUETTE_CENTER_Y, -13.58)
    rush.visible = false
    this.silhouetteRush = rush
    this.scene.add(rush)
  }

  /** 单钉悬挂的慢摆：左右相位错开，悬停时摆幅略大；掉落中的那块交给 updatePlateDrop */
  private updatePlateSway(): void {
    const t = this.elapsed
    const falling = this.plateFall?.side ?? null
    const sway = (plate: THREE.Group | null, side: 'L' | 'R', baseTilt: number, phase: number): void => {
      if (!plate || falling === side || this.plateDropped === side) return
      if (this.reducedMotion) {
        plate.rotation.z = baseTilt
        plate.rotation.x = 0
        return
      }
      const hovered = this.hoverDoor === side && (side === 'L' || this.resumeLevel !== null)
      const amp = hovered ? 0.05 : 0.032
      plate.rotation.z = baseTilt + Math.sin(t * 0.85 + phase) * amp + Math.sin(t * 2.7 + phase) * 0.004
      plate.rotation.x = Math.sin(t * 0.6 + phase * 1.7) * 0.007
    }
    sway(this.doorPlateL, 'L', 0.055, 0.3)
    sway(this.doorPlateR, 'R', 0.085, 1.9)
  }

  /** 牌子的掉落：向外松脱 → 重力下坠并翻面 → 轻弹一次 → 启动开门 */
  private updatePlateDrop(): void {
    const fall = this.plateFall
    if (!fall) return
    const plate = fall.side === 'L' ? this.doorPlateL : this.doorPlateR
    if (!plate) return
    const t = this.phaseTime
    const tip = this.reducedMotion ? 0.05 : PLATE_TIP_SECONDS
    const air = this.reducedMotion ? 0.22 : PLATE_FALL_SECONDS
    const bounce = this.reducedMotion ? 0 : PLATE_BOUNCE_SECONDS
    if (t < tip) {
      const p = t / tip
      plate.rotation.x = -0.28 * p
      plate.rotation.z = fall.baseRotZ + 0.02 * p
      return
    }
    if (t < tip + air) {
      const p = (t - tip) / air
      plate.position.y = fall.startY + (PLATE_LAND_Y - fall.startY) * p * p
      plate.rotation.x = -0.28 - (Math.PI / 2 - 0.28) * p
      plate.rotation.z = fall.baseRotZ + 0.02 + 0.12 * p
      return
    }
    if (!fall.landed) {
      fall.landed = true
      this.plateShakeUntil = t + 0.14
      this.sound.playPlateDrop()
    }
    if (t < tip + air + bounce) {
      const p = (t - tip - air) / bounce
      const k = Math.sin(Math.min(1, p) * Math.PI)
      plate.position.y = PLATE_LAND_Y + k * 0.045
      plate.rotation.x = -Math.PI / 2 + k * 0.05
      return
    }
    plate.position.y = PLATE_LAND_Y
    plate.rotation.x = -Math.PI / 2 + 0.02
    const side = fall.side
    this.plateDropped = side
    this.plateFall = null
    this.beginDoorOpen(side)
  }

  /** ready 阶段的坏灯频闪：每 2.4s 一个窗口，多数窗口抽一次 3 连短灭 */
  private readyFlicker(): number {
    const hash = (n: number): number => {
      const x = Math.sin(n * 127.1 + 311.7) * 43758.5453
      return x - Math.floor(x)
    }
    const t = this.elapsed - this.readyAt
    const slot = 2.4
    const index = Math.floor(t / slot)
    const local = t - index * slot
    if (hash(index * 3.1 + 9.4) > 0.82) return 1
    const start = 0.2 + hash(index * 7.3 + 1.9) * 0.9
    const b = local - start
    if (b < 0 || b >= 0.8) return 1
    if ((b >= 0 && b < 0.08) || (b >= 0.17 && b < 0.22) || (b >= 0.46 && b < 0.6)) return 0.06
    // 亮着的间隙保留一点电流抖动，避免「闪-稳-闪」太规整
    return 0.82 + hash(index + Math.floor(t * 40)) * 0.18
  }

  private makePlateMesh(
    canvas: HTMLCanvasElement,
    width: number,
    height: number,
    nailBias = 0.05,
  ): { group: THREE.Group; face: THREE.Mesh } | null {
    const texture = new THREE.CanvasTexture(canvas)
    texture.colorSpace = THREE.SRGBColorSpace
    texture.anisotropy = 4
    this.plateTextures.push(texture)
    const faceMaterial = new THREE.MeshBasicMaterial({
      map: texture,
      transparent: true,
      toneMapped: false,
      depthWrite: false,
    })
    const face = new THREE.Mesh(new THREE.PlaneGeometry(width, height), faceMaterial)
    face.position.set(-nailBias, -height / 2 - 0.004, 0.017)
    const back = new THREE.Mesh(
      new THREE.BoxGeometry(width, height, 0.018),
      new THREE.MeshStandardMaterial({ color: 0x1d1510, roughness: 0.75, metalness: 0.35 }),
    )
    back.position.set(-nailBias, -height / 2 - 0.004, 0.008)
    const group = new THREE.Group()
    group.add(back, face)
    return { group, face }
  }

  private readonly tick = (ts: number): void => {
    if (this.disposed) return
    this.rafId = requestAnimationFrame(this.tick)
    if (isDocumentBackgrounded()) {
      this.lastTs = null
      return
    }
    if (this.lastTs === null) {
      this.lastTs = ts
      return
    }
    const dt = Math.min(0.05, (ts - this.lastTs) / 1000)
    this.lastTs = ts
    this.elapsed += dt
    this.phaseTime += dt

    // 呼吸浮动 + 随机游走抖动（比逐帧白噪声柔和）
    this.jitterY = THREE.MathUtils.clamp(this.jitterY + (Math.random() - 0.5) * 0.0012, -0.012, 0.012)
    const breathe = Math.sin(this.elapsed * 2.1) * 0.012 + this.jitterY
    let glitch = this.crtPass.uniforms.glitch!.value as number
    let lampDip = 1
    // 未开局时吊灯接触不良：按时间窗随机抽 3 连短灭，点击起步后回到稳定
    const flicker = this.phase === 'ready' ? this.readyFlicker() : 1

    if (this.phase === 'walk') {
      const t = Math.min(1, this.phaseTime / WALK_SECONDS)
      this.updateWalkLines()
      this.camera.position.z = WALK_END_Z * easeInOutSine(t)
      // 步态对齐 0.95m/s：约 1.65 步/s 的碎步、左右换重心 + 一点失衡漂移
      this.camera.position.x = Math.sin(this.elapsed * 5.2) * 0.035 + Math.sin(this.elapsed * 1.1) * 0.02
      const stepBob = Math.abs(Math.sin(this.elapsed * 5.2)) * 0.008
      this.camera.position.y = 1.6 + breathe + stepBob
      // 紧张张望：左右门、天花板缓慢游移，最后 1.2s 缓慢回正
      const recentre = THREE.MathUtils.smoothstep(this.phaseTime, WALK_SECONDS - 1.3, WALK_SECONDS - 0.1)
      const amp = 1 - recentre
      let targetX = (Math.sin(this.elapsed * 0.55) * 0.5 + Math.sin(this.elapsed * 0.23 + 1.1) * 0.3) * 4 * amp
      let targetY = 1.5 + (Math.sin(this.elapsed * 0.42 + 0.7) * 0.5 + Math.sin(this.elapsed * 0.19) * 0.3) * 2.5 * amp

      // 尽头剪影：独白「两扇门……」期间把视线收回门缝，闪现前后各做一次坏灯
      if (this.silhouetteEnabled) {
        const lookBias = THREE.MathUtils.smoothstep(this.phaseTime, 8.3, 8.9) *
          (1 - THREE.MathUtils.smoothstep(this.phaseTime, 9.9, 10.5))
        targetX *= 1 - lookBias
        targetY = targetY * (1 - lookBias) + 0.95 * lookBias
        if (!this.silhouetteMarked && this.phaseTime >= SILHOUETTE_AT && this.phaseTime < SILHOUETTE_UNTIL + 0.05) {
          this.silhouetteMarked = true
          markSilhouetteSeen()
        }
        if (this.phaseTime >= SILHOUETTE_AT - 0.16 && this.phaseTime < SILHOUETTE_AT) lampDip = 0.35
        if (this.phaseTime >= SILHOUETTE_UNTIL && this.phaseTime < SILHOUETTE_UNTIL + 0.1) lampDip = 0.45
        const showEdge = this.phaseTime - SILHOUETTE_AT
        const hideEdge = this.phaseTime - SILHOUETTE_UNTIL
        let flash = 0
        if (showEdge >= 0 && showEdge < 0.06) flash = 0.55 * (1 - showEdge / 0.06)
        if (hideEdge >= 0 && hideEdge < 0.06) flash = Math.max(flash, 0.4 * (1 - hideEdge / 0.06))
        this.crtPass.uniforms.glitch!.value = flash
        glitch = flash
      } else {
        this.crtPass.uniforms.glitch!.value = 0
        glitch = 0
      }
      if (this.silhouette) {
        this.silhouette.visible = this.silhouetteEnabled &&
          this.phaseTime >= SILHOUETTE_AT && this.phaseTime < SILHOUETTE_UNTIL
      }

      const k = Math.min(1, dt * 1.6)
      this.gazeX += (targetX - this.gazeX) * k
      this.gazeY += (targetY - this.gazeY) * k
      this.camera.lookAt(this.gazeX, this.gazeY, -14)
      this.camera.rotateZ(Math.sin(this.elapsed * 1.1) * 0.015)
      if (t >= 1) {
        this.phase = 'choose'
        this.phaseTime = 0
        this.callbacks.onDoorPhase()
      }
    } else if (this.phase === 'choose') {
      this.camera.position.y = 1.6 + breathe
      const k = Math.min(1, dt * 1.6)
      this.gazeX += (0 - this.gazeX) * k
      this.gazeY += (1.5 - this.gazeY) * k
      this.camera.lookAt(this.gazeX, this.gazeY, -14)
    } else if (this.phase === 'plate') {
      this.camera.position.y = 1.6 + breathe
      const k = Math.min(1, dt * 1.6)
      this.gazeX += (this.doorFocusX - this.gazeX) * k
      this.gazeY += (1.5 - this.gazeY) * k
      this.camera.lookAt(this.gazeX, this.gazeY, -14)
      // 落地瞬间的细碎震屏
      if (this.phaseTime < this.plateShakeUntil) {
        const decay = (this.plateShakeUntil - this.phaseTime) / 0.14
        this.camera.position.y += (Math.random() - 0.5) * 0.014 * decay
      }
      this.updatePlateDrop()
    } else if (this.phase === 'glitch') {
      const glitchDuration = this.resumeAfterOpen ? GLITCH_SECONDS : RUSH_GLITCH_SECONDS
      const t = Math.min(1, this.phaseTime / glitchDuration)
      // 左门冲脸这段先不开 CRT：开门到黑场之间保持干净画面
      this.crtPass.uniforms.glitch!.value = this.resumeAfterOpen ? t : 0
      // 视线持续转向所选门；右门从 choose 直接进 glitch，也在这里完成转向
      const lookK = Math.min(1, dt * 1.6)
      this.gazeX += (this.doorFocusX - this.gazeX) * lookK
      this.gazeY += (1.5 - this.gazeY) * lookK
      this.camera.position.y = 1.6 + breathe + (Math.random() - 0.5) * 0.05 * t
      this.camera.lookAt(this.gazeX, this.gazeY, -14)
      this.camera.rotateZ((Math.random() - 0.5) * 0.06 * t)
      if (this.resumeAfterOpen ? this.doorPivotR : this.doorPivotL) {
        const door = this.resumeAfterOpen ? this.doorPivotR! : this.doorPivotL!
        const open = Math.min(1, this.phaseTime / OPEN_SECONDS)
        const sign = this.resumeAfterOpen ? -1 : 1
        door.rotation.y = this.openFrom + easeInOutCubic(open) * 1.85 * sign
      }
      if (!this.resumeAfterOpen && !this.reducedMotion) {
        if (!this.rushScarePlayed && this.phaseTime >= RUSH_SCARE_AT) {
          this.rushScarePlayed = this.sound.playRushScare()
        }
        this.updateSilhouetteRush(this.phaseTime)
        // 糊脸瞬间的撞击震屏，单独衰减，比开门抖动更硬
        if (this.phaseTime < this.rushShakeUntil) {
          const decay = (this.rushShakeUntil - this.phaseTime) / RUSH_SHAKE_SECONDS
          this.camera.position.x += (Math.random() - 0.5) * 0.05 * decay
          this.camera.position.y += (Math.random() - 0.5) * 0.06 * decay
          this.camera.rotateZ((Math.random() - 0.5) * 0.03 * decay)
        }
      } else {
        this.hideRush()
      }
      if (t >= 1) {
        if (this.resumeAfterOpen) {
          // 黑场由 App 的 vr-blackout + wake-blur 接管，这里直接交棒，避免叠两次黑屏
          this.phase = 'done'
          this.callbacks.onResume()
          return
        }
        this.phase = 'black'
        this.phaseTime = 0
      }
    } else if (this.phase === 'black') {
      // 先压到全黑，再停住几秒，让这一下沉下去后交棒游戏开场
      // 左门要等 3.02s 尖叫收尾；减弱动效没有冲脸，按原时长
      const holdSeconds = this.reducedMotion ? BLACK_SECONDS : BLACK_SECONDS + RUSH_BLACK_EXTRA
      const fadeSeconds = this.reducedMotion ? BLACK_SECONDS : BLACK_FADE_SECONDS
      const t = Math.min(1, this.phaseTime / fadeSeconds)
      // 冲脸已把画面糊黑时不要回退，否则会闪回一帧场景
      this.crtPass.uniforms.blackout!.value = Math.max(this.crtPass.uniforms.blackout!.value, t)
      if (this.phaseTime >= holdSeconds) {
        this.phase = 'done'
        this.callbacks.onComplete()
      }
    }

    if (this.silhouette && this.phase !== 'walk') this.silhouette.visible = false
    if (this.phase !== 'glitch') this.hideRush()
    this.updatePlateSway()
    this.lamp.intensity = 20 * (0.9 + Math.random() * 0.1) * (1 - glitch * 0.4) * flicker * lampDip
    if (this.bulbMat) this.bulbMat.emissiveIntensity = 4 * (0.12 + 0.88 * flicker)
    if (this.dust) {
      this.dust.rotation.y = Math.sin(this.elapsed * 0.05) * 0.03
      this.dust.position.y = Math.sin(this.elapsed * 0.3) * 0.05
    }
    this.crtPass.uniforms.time!.value = this.elapsed
    this.composer.render()
  }

  private retexture(root: THREE.Object3D): void {
    const wallTex = this.textures.get('corridor-wall')
    wallTex.wrapS = wallTex.wrapT = THREE.RepeatWrapping
    wallTex.repeat.set(2, 10)
    const floorTex = this.textures.get('corridor-floor')
    floorTex.wrapS = floorTex.wrapT = THREE.RepeatWrapping
    floorTex.repeat.set(2, 12)
    const doorTex = this.textures.get('corridor-door')
    const rustTex = this.textures.get('corridor-rust')
    rustTex.wrapS = rustTex.wrapT = THREE.RepeatWrapping
    const wallMat = new THREE.MeshStandardMaterial({ map: wallTex, bumpMap: wallTex, bumpScale: 0.03, roughness: 0.96 })
    const floorMat = new THREE.MeshStandardMaterial({ map: floorTex, bumpMap: floorTex, bumpScale: 0.02, roughness: 0.8 })
    const doorMat = new THREE.MeshStandardMaterial({ map: doorTex, bumpMap: doorTex, bumpScale: 0.02, roughness: 0.85 })
    const rustMat = new THREE.MeshStandardMaterial({ map: rustTex, bumpMap: rustTex, bumpScale: 0.015, roughness: 0.62, metalness: 0.45 })
    const ceilMat = new THREE.MeshStandardMaterial({ map: wallTex, color: 0x777777, roughness: 0.96 })
    const replaced = new Set<THREE.Material>()
    root.traverse((object) => {
      if (object.name.startsWith('Peel')) {
        // 几何剥片太「剪纸」，剥落感全部交给贴图
        object.visible = false
        return
      }
      if (!(object instanceof THREE.Mesh)) return
      object.castShadow = true
      object.receiveShadow = true
      if (!(object.material instanceof THREE.Material)) return
      // glb 里同名材质会带 .001/.002 后缀，必须按前缀匹配
      const name = object.material.name
      if (!name) return
      if (name.startsWith('MAT_Wall_Peeling') || name.startsWith('MAT_Wall_Stain')) {
        replaced.add(object.material)
        object.material = wallMat
      } else if (name.startsWith('MAT_Floor_Damp')) {
        replaced.add(object.material)
        object.material = floorMat
      } else if (name.startsWith('MAT_Ceiling')) {
        replaced.add(object.material)
        object.material = ceilMat
      } else if (name.startsWith('MAT_Door_Wood')) {
        replaced.add(object.material)
        object.material = doorMat
      } else if (name.startsWith('MAT_Frame') || name.startsWith('MAT_RustPipe')) {
        replaced.add(object.material)
        object.material = rustMat
      }
    })
    for (const material of replaced) material.dispose()
  }

  private buildAtmosphere(): void {
    const count = 120
    const positions = new Float32Array(count * 3)
    for (let i = 0; i < count; i += 1) {
      positions[i * 3] = (Math.random() - 0.5) * 2.2
      positions[i * 3 + 1] = Math.random() * 2.8 + 0.2
      positions[i * 3 + 2] = -Math.random() * 13
    }
    const dustGeo = new THREE.BufferGeometry()
    dustGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
    const dustMat = new THREE.PointsMaterial({
      color: 0x9a8f7a,
      map: this.textures.get('dust'),
      size: 0.035,
      transparent: true,
      opacity: 0.3,
      depthWrite: false,
    })
    this.dust = new THREE.Points(dustGeo, dustMat)
    this.scene.add(this.dust)

    this.buildFixtures()
    this.buildDressing()
    this.buildFloorDressing()
    this.buildProps()
  }

  /** 墙面灯具：暖壁灯 / 冷应急灯 / 门楣小灯。灯具是唯一发光体，光源在构造时已建好 */
  private buildFixtures(): void {
    if (this.fixturesBuilt) return
    this.fixturesBuilt = true
    const rustTex = this.textures.get('corridor-rust')
    const iron = new THREE.MeshStandardMaterial({ map: rustTex, roughness: 0.62, metalness: 0.45 })
    const warmLens = new THREE.MeshStandardMaterial({ color: 0x1c1309, emissive: 0xffa457, emissiveIntensity: 1.8, roughness: 0.6 })
    const coldLens = new THREE.MeshStandardMaterial({ color: 0x0d1512, emissive: 0x86b6c4, emissiveIntensity: 1.0, roughness: 0.6 })
    const doorLens = new THREE.MeshStandardMaterial({ color: 0x1c1309, emissive: 0xffb066, emissiveIntensity: 1.6, roughness: 0.6 })

    // 左墙暖壁灯：悬臂 + 锥形罩 + 灯泡（立体件，侧面看不会成霓虹条）
    const arm = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.05, 0.2), iron)
    arm.position.set(-1.24, 2.2, -3.2)
    const shade = new THREE.Mesh(new THREE.ConeGeometry(0.13, 0.16, 16, 1, true), iron)
    shade.position.set(-1.12, 2.12, -3.2)
    const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.035, 12, 8), warmLens)
    bulb.position.set(-1.12, 2.05, -3.2)

    // 右墙应急灯：铁盒 + 朝走廊的发光片
    const ebox = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.1, 0.12), iron)
    ebox.position.set(1.24, 2.05, -6.8)
    const lens = new THREE.Mesh(new THREE.PlaneGeometry(0.16, 0.07), coldLens)
    lens.position.set(1.148, 2.05, -6.8)
    lens.rotation.y = -Math.PI / 2

    const hood = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.09, 0.16), iron)
    hood.position.set(0, 2.56, -14.62)
    const doorPanel = new THREE.Mesh(new THREE.PlaneGeometry(0.3, 0.05), doorLens)
    doorPanel.position.set(0, 2.52, -14.53)

    this.scene.add(arm, shade, bulb, ebox, lens, hood, doorPanel)
  }

  /** 墙裙 + 压条 + 顶梁 + 顶面风管：只加装饰几何，不改 glb */
  private buildDressing(): void {
    if (this.dressing) return
    const group = new THREE.Group()

    const wainTex = this.textures.get('corridor-wainscot')
    wainTex.wrapS = wainTex.wrapT = THREE.RepeatWrapping
    wainTex.repeat.set(10, 1)
    const wainMat = new THREE.MeshStandardMaterial({
      map: wainTex,
      bumpMap: wainTex,
      bumpScale: 0.018,
      roughness: 0.92,
    })

    const doorTex = this.textures.get('corridor-door')
    const beamTex = doorTex.clone()
    beamTex.wrapS = beamTex.wrapT = THREE.RepeatWrapping
    beamTex.repeat.set(3, 1)
    beamTex.needsUpdate = true
    const trimMat = new THREE.MeshStandardMaterial({ map: beamTex, roughness: 0.78 })

    const rustTex = this.textures.get('corridor-rust')
    const ductMat = new THREE.MeshStandardMaterial({ map: rustTex, roughness: 0.6, metalness: 0.5 })

    const bandGeo = new THREE.PlaneGeometry(17.9, 0.74)
    const bandL = new THREE.Mesh(bandGeo, wainMat)
    bandL.position.set(-1.305, 0.55, -6.0)
    bandL.rotation.y = Math.PI / 2
    const bandR = new THREE.Mesh(bandGeo, wainMat)
    bandR.position.set(1.305, 0.55, -6.0)
    bandR.rotation.y = -Math.PI / 2

    const railGeo = new THREE.BoxGeometry(0.055, 0.05, 17.9)
    const railL = new THREE.Mesh(railGeo, trimMat)
    railL.position.set(-1.30, 0.945, -6.0)
    const railR = new THREE.Mesh(railGeo, trimMat)
    railR.position.set(1.30, 0.945, -6.0)

    const beamGeo = new THREE.BoxGeometry(2.62, 0.14, 0.18)
    for (const z of [0.6, -4.4, -9.4]) {
      const beam = new THREE.Mesh(beamGeo, trimMat)
      beam.position.set(0, 2.9, z)
      group.add(beam)
    }

    // 左侧顶面风管（走在横梁下方，避开吊灯绳）
    const duct = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.09, 17.4, 12, 1, true), ductMat)
    duct.rotation.x = Math.PI / 2
    duct.position.set(-0.92, 2.7, -6.0)
    group.add(duct)
    const collarGeo = new THREE.CylinderGeometry(0.115, 0.115, 0.06, 12, 1, true)
    for (const z of [0.4, -6.0, -12.4]) {
      const collar = new THREE.Mesh(collarGeo, ductMat)
      collar.rotation.x = Math.PI / 2
      collar.position.set(-0.92, 2.7, z)
      group.add(collar)
    }

    group.add(bandL, bandR, railL, railR)
    this.scene.add(group)
    this.dressing = group
  }

  /** 沿墙的生活痕迹：翻倒的椅子、血袋输液管、行李箱、破镜、寻人启事、旧手印 */
  private buildProps(): void {
    if (this.propsBuilt) return
    this.propsBuilt = true
    const doorTex = this.textures.get('corridor-door')
    const rustTex = this.textures.get('corridor-rust')
    const wood = new THREE.MeshStandardMaterial({ map: doorTex, color: 0xe6d2b4, roughness: 0.85 })
    const iron = new THREE.MeshStandardMaterial({ map: rustTex, roughness: 0.6, metalness: 0.5 })
    const leather = new THREE.MeshStandardMaterial({ color: 0x5a4234, roughness: 0.8 })
    const bloodBag = new THREE.MeshStandardMaterial({
      color: 0x5c0c10,
      roughness: 0.3,
      transparent: true,
      opacity: 0.9,
      emissive: 0x2a0608,
      emissiveIntensity: 1.0,
    })
    const rubber = new THREE.MeshStandardMaterial({ color: 0x141614, roughness: 0.6, metalness: 0.1 })
    const mirrorGlass = new THREE.MeshStandardMaterial({
      map: this.textures.get('corridor-mirror'),
      roughness: 0.2,
      metalness: 0.4,
      emissive: 0x05080a,
      emissiveIntensity: 0.6,
    })
    const shardMat = new THREE.MeshStandardMaterial({ color: 0x6a7a82, roughness: 0.25, metalness: 0.4 })

    // 1. 翻倒的椅子（左墙暖壁灯光池里）
    const chairGeo = mergeGeometries([
      propBox(0.42, 0.05, 0.4, 0, 0.44, 0),
      propBox(0.04, 0.44, 0.04, -0.18, 0.22, -0.17),
      propBox(0.04, 0.44, 0.04, 0.18, 0.22, -0.17),
      propBox(0.04, 0.44, 0.04, -0.18, 0.22, 0.17),
      propBox(0.04, 0.44, 0.04, 0.18, 0.22, 0.17),
      propBox(0.04, 0.5, 0.04, -0.18, 0.7, -0.17),
      propBox(0.04, 0.5, 0.04, 0.18, 0.7, -0.17),
      propBox(0.34, 0.07, 0.03, 0, 0.62, -0.17),
      propBox(0.34, 0.07, 0.03, 0, 0.8, -0.17),
    ])
    if (chairGeo) {
      propTransform(chairGeo, -0.9, 0.14, -4.85, 0.12, 0.8, 1.34)
      const chair = new THREE.Mesh(chairGeo, wood)
      chair.castShadow = true
      this.scene.add(chair)
    }

    // 2. 血袋与输液管（右墙冷应急灯池，像是刚被摘下扔在墙脚）
    const bagBase = new THREE.SphereGeometry(1, 12, 9)
    bagBase.scale(0.11, 0.15, 0.065)
    const port = new THREE.CylinderGeometry(0.015, 0.015, 0.06, 8)
    port.translate(0, -0.155, 0)
    const bagGeo = mergeGeometries([bagBase, port])
    if (bagGeo) {
      // 一只还挂在墙上，一只被扯下来摔在地面
      const bagHang = propTransform(bagGeo.clone(), 1.19, 1.12, -6.85, 0, 0, 0.12)
      const bagDrop = propTransform(bagGeo.clone(), 1.0, 0.09, -6.45, 1.45, 0.5, 0.55)
      const bags = new THREE.Mesh(mergeGeometries([bagHang, bagDrop])!, bloodBag)
      this.scene.add(bags)
    }
    const hook = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.1, 0.04), iron)
    hook.position.set(1.28, 1.38, -6.85)
    this.scene.add(hook)
    const label = new THREE.Mesh(
      new THREE.PlaneGeometry(0.07, 0.04),
      new THREE.MeshStandardMaterial({ color: 0xd9cfae, roughness: 0.9 }),
    )
    label.position.set(1.132, 1.11, -6.85)
    label.rotation.y = -Math.PI / 2
    this.scene.add(label)
    const tube = new THREE.Mesh(
      new THREE.TubeGeometry(new THREE.CatmullRomCurve3([
        new THREE.Vector3(1.19, 0.96, -6.85),
        new THREE.Vector3(1.12, 0.6, -6.78),
        new THREE.Vector3(1.02, 0.2, -6.62),
        new THREE.Vector3(0.86, 0.02, -6.4),
        new THREE.Vector3(0.62, 0.015, -6.1),
      ]), 28, 0.011, 6, false),
      rubber,
    )
    this.scene.add(tube)
    const needle = new THREE.Mesh(new THREE.CylinderGeometry(0.003, 0.003, 0.07, 6), iron)
    needle.rotation.z = Math.PI / 2
    needle.position.set(0.58, 0.012, -6.08)
    this.scene.add(needle)

    // 3. 行李箱（左墙暗处，只留轮廓）
    const caseGeo = mergeGeometries([
      propBox(0.52, 0.15, 0.34, 0, 0.075, 0),
      propBox(0.52, 0.04, 0.34, 0, 0.18, -0.04, -0.3, 0, 0),
    ])
    if (caseGeo) {
      propTransform(caseGeo, -0.82, 0, -8.9, 0, 0.35, 0)
      const suitcase = new THREE.Mesh(caseGeo, leather)
      this.scene.add(suitcase)
    }
    const strapGeo = mergeGeometries([
      propBox(0.05, 0.16, 0.35, -0.14, 0.085, 0),
      propBox(0.05, 0.16, 0.35, 0.14, 0.085, 0),
      propBox(0.14, 0.03, 0.03, 0, 0.21, 0.19),
    ])
    if (strapGeo) {
      propTransform(strapGeo, -0.82, 0, -8.9, 0, 0.35, 0)
      const straps = new THREE.Mesh(strapGeo, iron)
      this.scene.add(straps)
    }

    // 4. 破镜（右墙，吊灯光池边缘）
    const frameGeo = propBox(0.66, 0.96, 0.05, 0, 0.48, 0)
    propTransform(frameGeo, 1.255, 0, -10.6, 0, -Math.PI / 2, 0)
    this.scene.add(new THREE.Mesh(frameGeo, iron))
    const glassGeo = new THREE.PlaneGeometry(0.56, 0.86)
    propTransform(glassGeo, 1.224, 0.48, -10.6, 0, -Math.PI / 2, 0)
    this.scene.add(new THREE.Mesh(glassGeo, mirrorGlass))
    const shardGeo = mergeGeometries([
      propTransform(new THREE.PlaneGeometry(0.1, 0.14), 1.02, 0.005, -10.32, -Math.PI / 2, 0, 0.6),
      propTransform(new THREE.PlaneGeometry(0.07, 0.1), 1.12, 0.005, -10.48, -Math.PI / 2, 0, -0.4),
      propTransform(new THREE.PlaneGeometry(0.08, 0.11), 0.9, 0.005, -10.58, -Math.PI / 2, 0, 0.9),
    ])
    if (shardGeo) this.scene.add(new THREE.Mesh(shardGeo, shardMat))

    // 5. 墙上的旧手印（右墙近壁灯处 + 左墙暗处）
    const handMat = new THREE.MeshStandardMaterial({
      map: this.textures.get('corridor-handprints'),
      transparent: true,
      roughness: 0.9,
      depthWrite: false,
    })
    const handA = new THREE.Mesh(new THREE.PlaneGeometry(0.8, 0.8), handMat)
    handA.position.set(1.295, 1.3, -4.7)
    handA.rotation.y = -Math.PI / 2
    const handB = new THREE.Mesh(new THREE.PlaneGeometry(0.6, 0.6), handMat)
    handB.position.set(-1.295, 0.95, -8.2)
    handB.rotation.y = Math.PI / 2
    this.scene.add(handA, handB)

    // 6. 寻人启事：右半边被撕掉，照片只剩半张脸
    const poster = new THREE.Mesh(
      new THREE.PlaneGeometry(0.32, 0.43),
      new THREE.MeshStandardMaterial({
        map: this.textures.get('corridor-poster'),
        transparent: true,
        roughness: 0.92,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    )
    poster.position.set(-1.293, 1.42, -4.35)
    poster.rotation.y = Math.PI / 2 + 0.03
    this.scene.add(poster)
  }

  /** 地面：湿亮积水、血渍拖痕、门前暖光池 */
  private buildFloorDressing(): void {
    if (this.floorDressed) return
    this.floorDressed = true
    // 积水用烘焙贴花：深色水面 + 暖色灯影，靠贴图读"湿"，避免黑椭圆
    const puddleTex = this.textures.get('corridor-puddle')
    const puddleMat = new THREE.MeshBasicMaterial({
      map: puddleTex,
      transparent: true,
      depthWrite: false,
      toneMapped: false,
    })
    for (const [x, z, sx, sz, rot] of [
      [-0.45, -3.2, 1.0, 0.7, 0.4],
      [0.5, -7.6, 1.3, 0.9, -0.3],
      [-0.2, -11.2, 0.9, 0.6, 0.2],
      [0.2, -13.15, 1.5, 0.8, -0.15],
    ] as const) {
      const puddle = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), puddleMat)
      puddle.rotation.set(-Math.PI / 2, 0, rot)
      puddle.scale.set(sx, sz, 1)
      puddle.position.set(x, 0.006, z)
      this.scene.add(puddle)
    }

    const poolCanvas = document.createElement('canvas')
    poolCanvas.width = 256
    poolCanvas.height = 256
    const poolCtx = poolCanvas.getContext('2d')
    if (poolCtx) {
      const grad = poolCtx.createRadialGradient(128, 128, 8, 128, 128, 126)
      grad.addColorStop(0, 'rgba(255,176,102,0.16)')
      grad.addColorStop(0.45, 'rgba(255,150,80,0.07)')
      grad.addColorStop(1, 'rgba(255,140,70,0)')
      poolCtx.fillStyle = grad
      poolCtx.fillRect(0, 0, 256, 256)
    }
    const poolTex = new THREE.CanvasTexture(poolCanvas)
    poolTex.colorSpace = THREE.SRGBColorSpace
    const pool = new THREE.Mesh(
      new THREE.PlaneGeometry(4.2, 2.8),
      new THREE.MeshBasicMaterial({
        map: poolTex,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      }),
    )
    pool.rotation.x = -Math.PI / 2
    pool.position.set(0, 0.004, -13.2)
    this.scene.add(pool)

    const bloodTex = this.textures.get('corridor-blood')
    const blood = new THREE.Mesh(
      new THREE.PlaneGeometry(1.4, 1.0),
      new THREE.MeshStandardMaterial({
        map: bloodTex,
        transparent: true,
        roughness: 0.5,
        metalness: 0.1,
        depthWrite: false,
      }),
    )
    blood.rotation.set(-Math.PI / 2, 0, 0.6)
    blood.position.set(0.5, 0.005, -12.35)
    this.scene.add(blood)
  }
  /** 左门冲脸：先在门口露一小步，再沿视线正对镜头 0.11s 突进，最后 40% 由黑场接管 */
  private updateSilhouetteRush(t: number): void {
    const rush = this.silhouetteRush
    const material = this.rushMaterial
    if (!rush || !material) return
    if (t < RUSH_REVEAL_AT) {
      this.hideRush()
      return
    }
    const dashAt = RUSH_REVEAL_AT + RUSH_REVEAL_SECONDS
    rush.visible = true
    rush.scale.set(1, 1, 1)
    // s：门中心 → 镜头脚下这条线的推进比例，镜头已看向门，所以她始终在画面正中
    const place = (s: number): void => {
      rush.position.set(
        RUSH_DOOR_X + (0 - RUSH_DOOR_X) * s,
        SILHOUETTE_CENTER_Y,
        RUSH_DOOR_Z + (WALK_END_Z - RUSH_DOOR_Z) * s,
      )
    }
    if (t < dashAt) {
      // 露脸：从门里迈出小半步，淡入 0.08s
      const r = THREE.MathUtils.clamp((t - RUSH_REVEAL_AT) / RUSH_REVEAL_SECONDS, 0, 1)
      const e = r * r * (3 - 2 * r)
      material.opacity = Math.min(1, r / 0.25)
      place(RUSH_REVEAL_S * e)
      rush.rotation.z = 0
      return
    }
    material.opacity = 1
    const u = THREE.MathUtils.clamp((t - dashAt) / RUSH_DASH_SECONDS, 0, 1)
    const p = u * u
    place(RUSH_REVEAL_S + (RUSH_END_S - RUSH_REVEAL_S) * p)
    rush.rotation.z = -RUSH_TILT * Math.min(1, u * 3)
    // 逼近时就开始震，糊脸瞬间最狠；等全黑再震就看不见了
    if (u > 0.5 && !this.rushShaken) {
      this.rushShaken = true
      this.rushShakeUntil = this.phaseTime + RUSH_SHAKE_SECONDS
    }
    if (u > 0.6) {
      const cover = (u - 0.6) / 0.4
      this.crtPass.uniforms.blackout!.value = Math.max(this.crtPass.uniforms.blackout!.value, cover)
    }
  }

  private hideRush(): void {
    if (this.silhouetteRush) this.silhouetteRush.visible = false
    if (this.rushMaterial) this.rushMaterial.opacity = 0
    this.rushShaken = false
    this.rushScarePlayed = false
  }

  private updateWalkLines(): void {
    const line = WALK_LINES[this.walkLineIndex]
    if (!line) {
      if (this.walkLineOpen) {
        this.walkLineOpen = false
        this.callbacks.onWalkLine(null)
      }
      return
    }
    if (!this.walkLineOpen && this.phaseTime >= line.at) {
      this.walkLineOpen = true
      this.callbacks.onWalkLine(line.text)
      return
    }
    if (this.walkLineOpen && this.phaseTime >= (this.walkLineCloseTimes[this.walkLineIndex] ?? line.end)) {
      this.walkLineOpen = false
      this.walkLineIndex += 1
      this.callbacks.onWalkLine(null)
    }
  }

  private resize(): void {
    const width = this.canvas.clientWidth || window.innerWidth
    const height = this.canvas.clientHeight || window.innerHeight
    this.renderer.setSize(width, height, false)
    this.composer.setSize(width, height)
    this.camera.aspect = width / height
    this.camera.updateProjectionMatrix()
  }

  private disposeObject(root: THREE.Object3D): void {
    root.traverse((object) => {
      if (object instanceof THREE.Mesh) {
        object.geometry.dispose()
        const materials = Array.isArray(object.material) ? object.material : [object.material]
        for (const material of materials) material.dispose()
      }
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.loadToken += 1
    if (this.loadTimer !== null) window.clearTimeout(this.loadTimer)
    if (this.retryTimer !== null) window.clearTimeout(this.retryTimer)
    this.canvas.removeEventListener('pointermove', this.handlePointerMove)
    this.canvas.removeEventListener('pointerup', this.handlePointerUp)
    if (this.rafId !== null) cancelAnimationFrame(this.rafId)
    this.resizeObserver.disconnect()
    this.sound.stopCorridorDrone(0.4)
    for (const texture of this.plateTextures) texture.dispose()
    if (this.silhouetteTexture) this.silhouetteTexture.dispose()
    this.disposeObject(this.scene)
    this.crtPass.dispose()
    this.composer.dispose()
    this.renderer.dispose()
  }
}

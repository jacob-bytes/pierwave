import { useEffect, useMemo, useRef } from "react";
import {
  GLOBE_BREATH_PERIOD_MS,
  advanceGlobeRotation,
  globeCountryNodes,
  globeDepthAlpha,
  globeFacingLongitude,
  globeNodeRadius,
  globeRingPulse,
  globeSamplesFromMask,
  globeSummaryCountry,
  projectGlobePoint,
  type GlobeLandMask,
  type GlobeLandSample,
} from "@/lib/globeProjection";
import { usePrefersReducedMotion } from "@/lib/usePrefersReducedMotion";
import worldMapPaths from "@/lib/worldMapPaths.json";
import { cn } from "@/lib/utils";

/**
 * 探针页 Hero 右侧的可旋转点阵地球。
 *
 * 视觉是已确认的 D2：**不画球体填充**，只有
 * 1. 陆地点阵（离屏 canvas 从 `worldMapPaths.json` 采样，2° 网格）；
 * 2. 有节点的国家圆点（3–6px，离线国家加 warning 外环）；
 * 3. 汇总节点（节点数最多的国家）一圈 2.4s 的极轻呼吸环；
 * 4. 一层 12% foreground 的极淡圆形轮廓。
 *
 * 点阵透明度随正交投影深度 `z` 衰减（`z^0.22`），再叠一层 CSS 径向遮罩
 * 向边缘渐隐；没有连线、没有点击下钻，也不进入无障碍树。
 *
 * 生命周期由这一层负责：0.16 rad/s 的 rAF 自转、`prefers-reduced-motion`
 * 时静止面向节点最多的国家、IntersectionObserver / `document.hidden` 时暂停、
 * DPR 上限 2、卸载时清理 observer 与 rAF。主题变化只重读一次计算样式，
 * 不在每一帧调用 `getComputedStyle`。
 */

/** 国家路径的形状；与 `worldMapPaths.json` 的生成脚本一致。 */
interface CountryShape {
  d: string;
  c: [number, number];
}

const COUNTRIES = worldMapPaths as unknown as Record<string, CountryShape>;

/** 陆地遮罩的栅格尺寸；720×360 下 1° ≈ 2px，2° 采样点仍然落在陆地上。 */
const MASK_WIDTH = 720;
const MASK_HEIGHT = 360;
/** 遮罩里 alpha ≥ 128 才算陆地；这个阈值滤掉抗锯齿产生的半透明边。 */
const MASK_ALPHA_THRESHOLD = 128;
/** 中心点的最大不透明度；颜色本身已经是 muted，避免点阵压过 KPI。 */
const DOT_MAX_ALPHA = 0.9;
/** 透明度分桶数：每帧一次 fill 而不是每个点改一次 globalAlpha。 */
const DOT_ALPHA_BUCKETS = 10;
/** 圆点半径相对球直径的比例（CSS px）。 */
const DOT_RADIUS_RATIO = 0.0021;
/** 小屏上下限，避免 220px 高度的地球上点阵糊成一片。 */
const DOT_RADIUS_MIN = 0.55;
/** 离线外环：半径 +2.5px、1.5px 宽，和世界地图的语义一致。 */
const NODE_RING_OFFSET = 2.5;
const NODE_RING_WIDTH = 1.5;
/** 汇总节点呼吸环：在离线环之外再让出 1px，向外扩张 3px。 */
const BREATH_RING_GAP = 1;
const BREATH_RING_TRAVEL = 3;
/** 环的最强不透明度；只做「很轻」的一圈，压不过节点本身。 */
const BREATH_RING_MAX_ALPHA = 0.32;

let landMaskCache: GlobeLandMask | null | undefined;
let landSamplesCache: GlobeLandSample[] | null = null;

/**
 * 把世界地图路径填进离屏 canvas，取 alpha 作为陆地遮罩。
 *
 * 只在浏览器里执行；模块级缓存保证整个页面生命周期只栅格化一次。
 * 没有 canvas / Path2D 时返回 null，地球只画国家节点，不崩。
 */
function buildLandMask(): GlobeLandMask | null {
  if (typeof document === "undefined" || typeof Path2D === "undefined") {
    return null;
  }
  const canvas = document.createElement("canvas");
  canvas.width = MASK_WIDTH;
  canvas.height = MASK_HEIGHT;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;

  ctx.scale(MASK_WIDTH / 1000, MASK_HEIGHT / 500);
  // 遮罩只取 alpha，具体填什么颜色无关；用关键字，避免组件里出现颜色字面量。
  ctx.fillStyle = "white";
  for (const shape of Object.values(COUNTRIES)) {
    ctx.fill(new Path2D(shape.d), "evenodd");
  }

  const { data } = ctx.getImageData(0, 0, MASK_WIDTH, MASK_HEIGHT);
  const alpha = new Uint8ClampedArray(MASK_WIDTH * MASK_HEIGHT);
  for (let index = 0; index < alpha.length; index += 1) {
    alpha[index] = data[index * 4 + 3];
  }
  return { width: MASK_WIDTH, height: MASK_HEIGHT, alpha };
}

/** 陆地采样点；栅格化 + 采样各做一次，之后每帧只做投影。 */
function landSamples(): GlobeLandSample[] {
  if (landSamplesCache !== null) return landSamplesCache;
  if (typeof document === "undefined") return [];
  if (landMaskCache === undefined) landMaskCache = buildLandMask();
  landSamplesCache = landMaskCache
    ? globeSamplesFromMask(landMaskCache, undefined, MASK_ALPHA_THRESHOLD)
    : [];
  return landSamplesCache;
}

interface GlobeColors {
  dot: string | null;
  node: string | null;
  warning: string | null;
  ring: string | null;
}

/**
 * 读取当前主题下的 CSS 变量（一次性）。
 *
 * 这些变量在 `index.css` 里成对定义：`--globe-dot` 用 muted、节点用 primary、
 * 汇总节点呼吸环用 `--globe-ring`、轮廓是 foreground/12%；亮色下点阵换成
 * 更深一档的中性灰。缺变量时返回 null，对应图层直接不画，不在组件里写死颜色。
 */
function readGlobeColors(): GlobeColors {
  if (typeof document === "undefined") {
    return { dot: null, node: null, warning: null, ring: null };
  }
  const style = getComputedStyle(document.documentElement);
  const read = (name: string) => {
    const value = style.getPropertyValue(name).trim();
    return value.length > 0 ? value : null;
  };
  return {
    dot: read("--globe-dot"),
    node: read("--globe-node"),
    warning: read("--globe-warning"),
    ring: read("--globe-ring"),
  };
}

const TAU = Math.PI * 2;
const DEG = Math.PI / 180;

export interface NodeGlobeProps {
  /** 公开页的节点列表；只读取 id / 国家代码 / 在线状态。 */
  servers: readonly {
    id: string;
    name?: string;
    country_code?: string | null;
    online: boolean;
  }[];
  className?: string;
}

export function NodeGlobe({ servers, className }: NodeGlobeProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const discRef = useRef<HTMLDivElement>(null);
  /** 跨 effect 重建保留旋转角度，数据 20 秒一刷不会把地球「拨回去」。 */
  const rotationRef = useRef(0);
  const reducedMotion = usePrefersReducedMotion();

  const nodes = useMemo(() => globeCountryNodes(servers), [servers]);
  const facingLon = useMemo(() => globeFacingLongitude(nodes), [nodes]);
  const summary = useMemo(() => globeSummaryCountry(nodes), [nodes]);
  const samples = useMemo(() => landSamples(), []);

  useEffect(() => {
    const canvas = canvasRef.current;
    const disc = discRef.current;
    if (!canvas || !disc) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    // 一帧内反复读写的小状态集中在一个对象里：rAF / observer 回调改它，
    // 不触发 React 重渲染（linter 也不会把闭包变量误判成 render 变量）。
    const runtime = {
      colors: readGlobeColors(),
      cssSize: 0,
      dpr: 1,
      visible: true,
      running: false,
      disposed: false,
      raf: 0,
      lastTime: 0,
      /** 汇总节点呼吸环的相位 0..1；reduced-motion 时恒为 0 且不画。 */
      pulse: 0,
    };

    const draw = () => {
      if (runtime.cssSize <= 0) return;
      const pixelWidth = canvas.width;
      const pixelHeight = canvas.height;
      const cx = pixelWidth / 2;
      const cy = pixelHeight / 2;
      // 留 1 个设备像素给轮廓，圆不会被画布边缘切掉。
      const radius = Math.max(0, Math.min(pixelWidth, pixelHeight) / 2 - 1);
      const rotation = rotationRef.current;

      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, pixelWidth, pixelHeight);

      // 陆地点阵：按深度分桶，一次 fill 一整桶，避免逐点改 globalAlpha。
      if (runtime.colors.dot && samples.length > 0) {
        const dotRadius =
          Math.max(DOT_RADIUS_MIN, runtime.cssSize * DOT_RADIUS_RATIO) *
          runtime.dpr;
        const buckets = Array.from(
          { length: DOT_ALPHA_BUCKETS },
          () => new Path2D(),
        );
        for (const sample of samples) {
          const point = projectGlobePoint(sample.lon, sample.lat, rotation);
          if (!point.visible) continue;
          const sx = cx + point.x * radius;
          const sy = cy - point.y * radius;
          const alpha = globeDepthAlpha(point.z) * DOT_MAX_ALPHA;
          const bucket = Math.min(
            DOT_ALPHA_BUCKETS - 1,
            Math.floor((alpha / DOT_MAX_ALPHA) * DOT_ALPHA_BUCKETS),
          );
          buckets[bucket].moveTo(sx + dotRadius, sy);
          buckets[bucket].arc(sx, sy, dotRadius, 0, TAU);
        }
        ctx.fillStyle = runtime.colors.dot;
        for (let bucket = 0; bucket < DOT_ALPHA_BUCKETS; bucket += 1) {
          ctx.globalAlpha = ((bucket + 1) / DOT_ALPHA_BUCKETS) * DOT_MAX_ALPHA;
          ctx.fill(buckets[bucket]);
        }
        ctx.globalAlpha = 1;
      }

      // 国家节点：按节点数 3–6px；离线国家加 warning 外环。
      for (const node of nodes) {
        const point = projectGlobePoint(node.lon, node.lat, rotation);
        if (!point.visible) continue;
        const sx = cx + point.x * radius;
        const sy = cy - point.y * radius;
        const nodeRadius = globeNodeRadius(node.total) * runtime.dpr;

        if (node.offline > 0 && runtime.colors.warning) {
          ctx.beginPath();
          ctx.arc(
            sx,
            sy,
            nodeRadius + NODE_RING_OFFSET * runtime.dpr,
            0,
            TAU,
          );
          ctx.strokeStyle = runtime.colors.warning;
          ctx.lineWidth = NODE_RING_WIDTH * runtime.dpr;
          ctx.stroke();
        }

        if (runtime.colors.node) {
          ctx.beginPath();
          ctx.arc(sx, sy, nodeRadius, 0, TAU);
          ctx.fillStyle = runtime.colors.node;
          ctx.globalAlpha = 0.85 + point.z * 0.15;
          ctx.fill();
          ctx.globalAlpha = 1;
        }
      }

      // 汇总节点（节点数最多的国家）的呼吸环：2.4s 向外扩 3px 同时淡出。
      // `prefers-reduced-motion` 下整圈不画；颜色只来自 `--globe-ring`。
      if (!reducedMotion && summary && runtime.colors.ring) {
        const point = projectGlobePoint(summary.lon, summary.lat, rotation);
        if (point.visible) {
          const sx = cx + point.x * radius;
          const sy = cy - point.y * radius;
          const pulse = runtime.pulse;
          const ringRadius =
            (globeNodeRadius(summary.total) +
              NODE_RING_OFFSET +
              BREATH_RING_GAP +
              pulse * BREATH_RING_TRAVEL) *
            runtime.dpr;
          ctx.beginPath();
          ctx.arc(sx, sy, ringRadius, 0, TAU);
          ctx.strokeStyle = runtime.colors.ring;
          ctx.lineWidth = runtime.dpr;
          ctx.globalAlpha = BREATH_RING_MAX_ALPHA * (1 - pulse);
          ctx.stroke();
          ctx.globalAlpha = 1;
        }
      }
    };

    const frame = (time: number) => {
      runtime.raf = 0;
      if (!runtime.running || runtime.disposed) return;
      // 切回页签 / 停掉 observer 再恢复时 lastTime 是 0，这一帧只落定不推进，
      // 避免把暂停的几十秒一次性转完。
      if (runtime.lastTime === 0) runtime.lastTime = time;
      const deltaSeconds = Math.min(
        0.1,
        Math.max(0, (time - runtime.lastTime) / 1000),
      );
      runtime.lastTime = time;
      rotationRef.current = advanceGlobeRotation(
        rotationRef.current,
        deltaSeconds,
      );
      runtime.pulse = globeRingPulse(time);
      draw();
      if (runtime.running) runtime.raf = requestAnimationFrame(frame);
    };

    const stop = () => {
      runtime.running = false;
      runtime.lastTime = 0;
      if (runtime.raf !== 0) {
        cancelAnimationFrame(runtime.raf);
        runtime.raf = 0;
      }
    };

    const start = () => {
      if (
        runtime.disposed ||
        reducedMotion ||
        runtime.running ||
        !runtime.visible
      ) {
        return;
      }
      if (typeof document !== "undefined" && document.hidden) return;
      runtime.running = true;
      runtime.lastTime = 0;
      runtime.raf = requestAnimationFrame(frame);
    };

    const measure = () => {
      const rect = disc.getBoundingClientRect();
      const nextSize = Math.max(0, Math.min(rect.width, rect.height));
      const nextDpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
      if (Math.abs(nextSize - runtime.cssSize) < 0.5 && nextDpr === runtime.dpr) {
        return;
      }
      runtime.cssSize = nextSize;
      runtime.dpr = nextDpr;
      canvas.width = Math.max(1, Math.round(runtime.cssSize * runtime.dpr));
      canvas.height = Math.max(1, Math.round(runtime.cssSize * runtime.dpr));
      draw();
    };

    if (reducedMotion) {
      // 静止版本：面向节点最多的国家；没有节点时面向亚洲。
      rotationRef.current = facingLon * DEG;
      measure();
      draw();
    } else {
      measure();
      start();
    }

    const intersectionObserver =
      typeof IntersectionObserver === "function"
        ? new IntersectionObserver(
            (entries) => {
              runtime.visible = entries.some(
                (entry) => entry.isIntersecting,
              );
              if (runtime.visible) start();
              else stop();
            },
            { threshold: 0.01 },
          )
        : null;
    intersectionObserver?.observe(disc);

    const resizeObserver =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(() => measure())
        : null;
    resizeObserver?.observe(disc);

    const onVisibilityChange = () => {
      if (document.hidden) stop();
      else start();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    // 主题切换由 `lib/theme.ts` 写 class / data-theme：只在这时重读一次颜色，
    // 不在 rAF 里每帧 getComputedStyle。
    const themeObserver = new MutationObserver(() => {
      runtime.colors = readGlobeColors();
      draw();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme", "style"],
    });

    return () => {
      runtime.disposed = true;
      stop();
      intersectionObserver?.disconnect();
      resizeObserver?.disconnect();
      themeObserver.disconnect();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [nodes, reducedMotion, samples, facingLon, summary]);

  return (
    <div
      data-node-globe
      data-globe-mode={reducedMotion ? "static" : "spin"}
      data-globe-facing={reducedMotion ? Math.round(facingLon) : undefined}
      data-globe-land-samples={samples.length}
      data-globe-nodes={nodes.length}
      data-globe-summary={summary?.country ?? undefined}
      data-globe-breathe={reducedMotion ? "off" : "on"}
      data-globe-breath-period={GLOBE_BREATH_PERIOD_MS}
      aria-hidden="true"
      className={cn("pointer-events-none select-none", className)}
    >
      <div
        ref={discRef}
        className="relative mx-auto aspect-square h-full max-w-full"
        data-globe-disc
      >
        {/* 径向遮罩只作用在点阵画布上，12% 的轮廓另用 DOM 圆环画，
            否则描边正好落在 mask 的透明端，会整圈消失。 */}
        <canvas
          ref={canvasRef}
          data-globe-canvas
          className="globe-fade block h-full w-full"
        />
        <div
          data-globe-outline
          style={{ borderColor: "var(--globe-outline)" }}
          className="pointer-events-none absolute inset-0 rounded-full border"
        />
      </div>
    </div>
  );
}

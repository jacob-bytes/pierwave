import { useEffect, useMemo, useRef, useState } from "react";
import { countryDisplayName } from "@/lib/country";
import {
  GLOBE_BREATH_PERIOD_MS,
  advanceGlobeRotation,
  globeCountryNodes,
  globeDepthAlpha,
  globeDiscOffset,
  globeFacingLongitude,
  globeNodeRadius,
  globeRingPulse,
  globeSamplesFromMask,
  globeSummaryCountry,
  projectGlobePoint,
  type GlobeCountryNode,
  type GlobeCountryStatus,
  type GlobeLandMask,
  type GlobeLandSample,
} from "@/lib/globeProjection";
import { useI18n } from "@/i18n";
import { usePrefersReducedMotion } from "@/lib/usePrefersReducedMotion";
import worldMapPaths from "@/lib/worldMapPaths.json";
import { cn } from "@/lib/utils";

/**
 * 状态页头部的可旋转点阵地球。
 *
 * 视觉是已确认的 D3：**不套卡片、不画球体轮廓**，只保留
 * 1. 陆地点阵（离屏 canvas 从 `worldMapPaths.json` 采样，1.5° 网格）；
 * 2. 有节点的国家圆点（直径 4–9px，按台数变大），颜色表达状态：
 *    全在线 success / 部分离线 warning / 全离线 destructive，外面一圈
 *    2px `--globe-node-stroke`（卡片色）描边，像一盏盏亮着的灯；
 * 3. 汇总节点（节点数最多的国家）一圈 2.4s 的极轻呼吸环；
 * 4. 一层 primary 3–4% 的径向光晕，把球「托」在页面背景上。
 *
 * 点阵透明度随正交投影深度 `z` 衰减（`z^0.22`），再叠一层 CSS 径向遮罩
 * 向边缘渐隐；没有连线、没有点击下钻。
 *
 * 交互只有悬停：命中球面上的国家圆点后给出 tooltip（国家名、总 / 在线 /
 * 离线台数、最多 3 个节点名）。命中判定与绘制共用 `projectGlobePoint` +
 * `globeDiscOffset`，画面与热区不会错位；球本身仍是 `aria-hidden`，同一份
 * 数据在下方节点卡片里完整可读。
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

/** 陆地遮罩的栅格尺寸；720×360 下 1° ≈ 2px，1.5° 采样点仍然落在陆地上。 */
const MASK_WIDTH = 720;
const MASK_HEIGHT = 360;
/** 遮罩里 alpha ≥ 128 才算陆地；这个阈值滤掉抗锯齿产生的半透明边。 */
const MASK_ALPHA_THRESHOLD = 128;
/**
 * 陆地点阵的最大不透明度。
 *
 * 颜色本身已经带好了对比度（暗色 foreground 45%、亮色 slate 灰），
 * 这里只负责深度衰减；不再把颜色整体压到 60%，否则球面会又灰又虚。
 */
const DOT_MAX_ALPHA = 1;
/** 透明度分桶数：每帧一次 fill 而不是每个点改一次 globalAlpha。 */
const DOT_ALPHA_BUCKETS = 10;
/** 圆点半径相对球直径的比例（CSS px）；比旧版略增，点阵更「实」。 */
const DOT_RADIUS_RATIO = 0.0028;
/** 小屏上下限，避免小地球上的点阵糊成一片。 */
const DOT_RADIUS_MIN = 0.65;
/** 节点描边：卡片色、2px，紧贴圆点外侧，形成「灯」的亮边。 */
const NODE_STROKE_WIDTH = 2;
/** 悬停命中半径在节点半径之外多给 6px，小点也容易指到。 */
const NODE_HIT_SLOP = 6;
/** 汇总节点呼吸环：在节点描边之外再让出 1px，向外扩张 3px。 */
const BREATH_RING_GAP = 1;
const BREATH_RING_TRAVEL = 3;
/** 环的最强不透明度；只做「很轻」的一圈，压不过节点本身。 */
const BREATH_RING_MAX_ALPHA = 0.32;
/** 旋转时每 180ms 重新判定一次悬停，不让 tooltip 停在已经转走的国家上。 */
const HOVER_RECHECK_MS = 180;
/**
 * tooltip 与 disc 左右边缘至少留出的距离（tooltip 最宽 220px，半宽 110px
 * 再加 1px 边框），避免贴边时溢出页面造成横向滚动。
 */
const TOOLTIP_EDGE_INSET = 112;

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
  /** 按国家状态取色：全在线 / 部分离线 / 全离线。 */
  status: Record<GlobeCountryStatus, string | null>;
  /** 圆点描边（卡片色），把节点从点阵里「挖」出来。 */
  nodeStroke: string | null;
  ring: string | null;
}

/**
 * 读取当前主题下的 CSS 变量（一次性）。
 *
 * 这些变量在 `index.css` 里成对定义：`--globe-dot` 暗色取 foreground 45%、亮色取 slate 灰；
 * `--globe-online` / `--globe-partial` / `--globe-offline` 分别是
 * success / warning / destructive；描边是 `--globe-node-stroke`；汇总节点
 * 呼吸环是 `--globe-ring`。缺变量时返回 null，对应图层直接不画，不在组件里
 * 写死颜色。
 */
function readGlobeColors(): GlobeColors {
  if (typeof document === "undefined") {
    return {
      dot: null,
      status: { online: null, partial: null, offline: null },
      nodeStroke: null,
      ring: null,
    };
  }
  const style = getComputedStyle(document.documentElement);
  const read = (name: string) => {
    const value = style.getPropertyValue(name).trim();
    return value.length > 0 ? value : null;
  };
  return {
    dot: read("--globe-dot"),
    status: {
      online: read("--globe-online"),
      partial: read("--globe-partial"),
      offline: read("--globe-offline"),
    },
    nodeStroke: read("--globe-node-stroke"),
    ring: read("--globe-ring"),
  };
}

const TAU = Math.PI * 2;
const DEG = Math.PI / 180;

/** 三档状态在悬停 tooltip 里的文字与颜色；颜色仍只来自 token。 */
const STATUS_LABEL_KEY: Record<GlobeCountryStatus, string> = {
  online: "publicStatus.hero.globeStatusOnline",
  partial: "publicStatus.hero.globeStatusPartial",
  offline: "publicStatus.hero.globeStatusOffline",
};
const STATUS_TEXT_CLASS: Record<GlobeCountryStatus, string> = {
  online: "text-success",
  partial: "text-warning",
  offline: "text-destructive",
};

/** 悬停中的国家；坐标相对 disc 左上角，tooltip 直接按它定位。 */
interface GlobeTip {
  country: string;
  status: GlobeCountryStatus;
  total: number;
  online: number;
  offline: number;
  names: string[];
  x: number;
  y: number;
}

export interface NodeGlobeProps {
  /** 公开页的节点列表；只读取 id / 名称 / 国家代码 / 在线状态。 */
  servers: readonly {
    id: string;
    name?: string;
    country_code?: string | null;
    online: boolean;
  }[];
  className?: string;
}

export function NodeGlobe({ servers, className }: NodeGlobeProps) {
  const { t, locale } = useI18n();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const discRef = useRef<HTMLDivElement>(null);
  /** 跨 effect 重建保留旋转角度，数据 20 秒一刷不会把地球「拨回去」。 */
  const rotationRef = useRef(0);
  const reducedMotion = usePrefersReducedMotion();
  const [tip, setTip] = useState<GlobeTip | null>(null);

  const nodes = useMemo(() => globeCountryNodes(servers), [servers]);
  const facingLon = useMemo(() => globeFacingLongitude(nodes), [nodes]);
  const summary = useMemo(() => globeSummaryCountry(nodes), [nodes]);
  const samples = useMemo(() => landSamples(), []);
  const statusCounts = useMemo(() => {
    const counts: Record<GlobeCountryStatus, number> = {
      online: 0,
      partial: 0,
      offline: 0,
    };
    for (const node of nodes) counts[node.status] += 1;
    return counts;
  }, [nodes]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const disc = discRef.current;
    if (!canvas || !disc) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    // 一帧内反复读写的小状态集中在一个对象里：rAF / observer / 指针回调改它，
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
      /** 最近一次指针位置（client 坐标）；离开球面后为 null。 */
      pointer: null as { x: number; y: number } | null,
      /** 上一次重新判定悬停的时间，旋转时按 `HOVER_RECHECK_MS` 节流。 */
      hoverCheckedAt: 0,
    };

    /** 命中判定：返回离指针最近、且在节点半径 + 6px 内的国家。 */
    const hitTest = (clientX: number, clientY: number) => {
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      const radius = Math.min(rect.width, rect.height) / 2 - 1;
      let best: { node: GlobeCountryNode; x: number; y: number } | null = null;
      let bestDistance = Number.POSITIVE_INFINITY;
      for (const node of nodes) {
        const point = projectGlobePoint(node.lon, node.lat, rotationRef.current);
        const offset = globeDiscOffset(point, radius);
        if (!offset) continue;
        const x = offset.x + rect.width / 2;
        const y = offset.y + rect.height / 2;
        const distance = Math.hypot(
          clientX - (centerX + offset.x),
          clientY - (centerY + offset.y),
        );
        const reach = globeNodeRadius(node.total) + NODE_HIT_SLOP;
        if (distance <= reach && distance < bestDistance) {
          best = { node, x, y };
          bestDistance = distance;
        }
      }
      return best;
    };

    const clampLeft = (x: number) => {
      const size = canvas.getBoundingClientRect().width;
      const inset = Math.min(TOOLTIP_EDGE_INSET, size / 2);
      return Math.min(Math.max(x, inset), size - inset);
    };

    /** 指针所在的节点 → tooltip；同一国家同一位置不重复 setState。 */
    const updateHover = () => {
      const pointer = runtime.pointer;
      if (!pointer) return;
      const hit = hitTest(pointer.x, pointer.y);
      const next: GlobeTip | null = hit
        ? {
            country: hit.node.country,
            status: hit.node.status,
            total: hit.node.total,
            online: hit.node.online,
            offline: hit.node.offline,
            names: hit.node.topNames,
            x: clampLeft(hit.x),
            y: hit.y,
          }
        : null;
      setTip((previous) => {
        if (previous === null && next === null) return previous;
        if (
          previous &&
          next &&
          previous.country === next.country &&
          Math.round(previous.x) === Math.round(next.x) &&
          Math.round(previous.y) === Math.round(next.y)
        ) {
          return previous;
        }
        return next;
      });
    };

    const draw = () => {
      if (runtime.cssSize <= 0) return;
      const pixelWidth = canvas.width;
      const pixelHeight = canvas.height;
      const cx = pixelWidth / 2;
      const cy = pixelHeight / 2;
      // 留 1 个设备像素给球缘，圆不会被画布边缘切掉。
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
          const offset = globeDiscOffset(point, radius);
          if (!offset) continue;
          const sx = cx + offset.x;
          const sy = cy + offset.y;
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

      // 国家节点：半径随台数 2–4.5px（直径 4–9px）；填充色表达状态，外圈卡片色描边。
      for (const node of nodes) {
        const point = projectGlobePoint(node.lon, node.lat, rotation);
        const offset = globeDiscOffset(point, radius);
        if (!offset) continue;
        const sx = cx + offset.x;
        const sy = cy + offset.y;
        const nodeRadius = globeNodeRadius(node.total) * runtime.dpr;
        const fill = runtime.colors.status[node.status];

        if (fill) {
          ctx.beginPath();
          ctx.arc(sx, sy, nodeRadius, 0, TAU);
          ctx.fillStyle = fill;
          ctx.globalAlpha = 0.88 + point.z * 0.12;
          ctx.fill();
          ctx.globalAlpha = 1;
        }

        if (runtime.colors.nodeStroke) {
          // 描边落在填充之外（半径 + 半个线宽），不吞掉状态色的面积。
          ctx.beginPath();
          ctx.arc(
            sx,
            sy,
            nodeRadius + (NODE_STROKE_WIDTH * runtime.dpr) / 2,
            0,
            TAU,
          );
          ctx.strokeStyle = runtime.colors.nodeStroke;
          ctx.lineWidth = NODE_STROKE_WIDTH * runtime.dpr;
          ctx.stroke();
        }
      }

      // 汇总节点（节点数最多的国家）的呼吸环：2.4s 向外扩 3px 同时淡出。
      // `prefers-reduced-motion` 下整圈不画；颜色只来自 `--globe-ring`。
      if (!reducedMotion && summary && runtime.colors.ring) {
        const point = projectGlobePoint(summary.lon, summary.lat, rotation);
        const offset = globeDiscOffset(point, radius);
        if (offset) {
          const sx = cx + offset.x;
          const sy = cy + offset.y;
          const pulse = runtime.pulse;
          const ringRadius =
            (globeNodeRadius(summary.total) +
              NODE_STROKE_WIDTH +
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
      // 球在转，指针不动也可能换到另一个国家：按固定间隔重新判定一次。
      if (runtime.pointer && time - runtime.hoverCheckedAt >= HOVER_RECHECK_MS) {
        runtime.hoverCheckedAt = time;
        updateHover();
      }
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

    const onPointerMove = (event: PointerEvent) => {
      runtime.pointer = { x: event.clientX, y: event.clientY };
      updateHover();
    };
    const onPointerLeave = () => {
      runtime.pointer = null;
      setTip(null);
    };
    disc.addEventListener("pointermove", onPointerMove);
    disc.addEventListener("pointerleave", onPointerLeave);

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
      disc.removeEventListener("pointermove", onPointerMove);
      disc.removeEventListener("pointerleave", onPointerLeave);
      intersectionObserver?.disconnect();
      resizeObserver?.disconnect();
      themeObserver.disconnect();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [nodes, reducedMotion, samples, facingLon, summary]);

  const tipCountryName = tip
    ? (countryDisplayName(tip.country, locale) ?? tip.country)
    : null;
  const tipBelow = tip !== null && tip.y < 96;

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
      data-globe-status-online={statusCounts.online}
      data-globe-status-partial={statusCounts.partial}
      data-globe-status-offline={statusCounts.offline}
      data-globe-hovered={tip?.country}
      aria-hidden="true"
      className={cn("relative select-none", className)}
    >
      <div
        ref={discRef}
        data-globe-disc
        className="relative mx-auto aspect-square h-full max-w-full"
      >
        {/* 极淡的 primary 径向光晕：球没有填充色，这一层只负责把它托在页面上。 */}
        <div
          aria-hidden="true"
          data-globe-glow
          className="globe-glow pointer-events-none absolute inset-0 rounded-full"
        />
        {/* 径向遮罩只作用在点阵画布上，背面与边缘渐隐；球体轮廓本身不画。 */}
        <canvas
          ref={canvasRef}
          data-globe-canvas
          className="globe-fade pointer-events-none relative block h-full w-full"
        />
        {tip && tipCountryName ? (
          <div
            role="tooltip"
            data-globe-tooltip
            data-globe-tooltip-country={tip.country}
            data-globe-tooltip-status={tip.status}
            className="pointer-events-none absolute z-20 w-max max-w-[220px] rounded-lg border border-border bg-popover px-2.5 py-2 text-xs leading-normal text-popover-foreground shadow-lg/40"
            style={{
              left: tip.x,
              top: tipBelow ? tip.y + 14 : tip.y - 12,
              transform: `translate(-50%, ${tipBelow ? "0" : "-100%"})`,
            }}
          >
            <div
              data-globe-tooltip-name
              className="truncate font-medium text-foreground"
            >
              {tipCountryName}
            </div>
            <div
              data-globe-tooltip-counts
              className="tnum mt-1 flex items-baseline gap-x-2 text-muted-foreground"
            >
              <span>
                {t("publicStatus.hero.globeTotal", { total: tip.total })}
              </span>
              <span>
                {t("publicStatus.hero.globeOnline", { online: tip.online })}
              </span>
              <span>
                {t("publicStatus.hero.globeOffline", { offline: tip.offline })}
              </span>
            </div>
            <div
              data-globe-tooltip-status-line
              data-globe-tooltip-tone={tip.status}
              className={cn(
                "mt-1 text-xs font-medium",
                STATUS_TEXT_CLASS[tip.status],
              )}
            >
              {t(STATUS_LABEL_KEY[tip.status])}
            </div>
            {tip.names.length > 0 ? (
              <div
                data-globe-tooltip-names
                className="mt-1 truncate text-muted-foreground"
              >
                {tip.names.join(" · ")}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

import type { ThreadScene, TraceModel } from "./TraceState";

export type CpuStep = { tid: number; seq: number; scene?: ThreadScene; name: string; flags: number };

// Include the owner carried into this tick as well as every recorded switch.
// Tick precision gives ordering, not sub-tick execution durations.
export function cpuActivity(model: TraceModel, tick: string | null): CpuStep[] {
    if (tick === null) return [];
    const time = BigInt(tick);
    const segments = model.openSegment ? [...model.segments, model.openSegment] : model.segments;
    return segments.filter(segment => BigInt(segment.startTick) <= time
        && (segment.endTick !== null ? BigInt(segment.endTick) >= time
            : segment === model.openSegment || segment.startTick === tick
                || (segment.observedThroughTick !== undefined && time <= BigInt(segment.observedThroughTick))))
        .map(segment => {
            const scene = segment.startTick === tick
                ? model.history.find(scene => scene.lastSeq === segment.startSeq)
                : [...model.history].reverse().find(scene => scene.lastTick !== null && BigInt(scene.lastTick) < time
                    && scene.currentTid === segment.tid && scene.openSegment?.startSeq === segment.startSeq);
            const thread = scene?.threads.find(thread => thread.tid === segment.tid)
                ?? model.threads.find(thread => thread.tid === segment.tid);
            return { tid: segment.tid, seq: segment.startSeq, scene: scene?.integrity === "valid" ? scene : undefined,
                name: thread?.name ?? `thread ${segment.tid}`, flags: thread?.flags ?? 0 };
        });
}

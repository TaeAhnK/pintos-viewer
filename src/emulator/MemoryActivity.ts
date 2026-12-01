import type { MemoryModel } from "./MemoryState";
import type { TraceEvent } from "./TraceReader";

export const memoryActions: Record<number, string> = { 10: "시작", 11: "폴트", 12: "확보", 13: "적재",
    14: "해제", 15: "교체", 16: "스왑 아웃", 17: "스왑 인", 18: "스왑 해제", 19: "등록", 20: "페이지 해제" };
export function memoryActivity(model: MemoryModel, tick: string | null, seq = Number.MAX_SAFE_INTEGER) {
    const bucket = model.tickEvents.find(item => item.tick === tick);
    const frames = new Map<number, TraceEvent[]>(), pages = new Map<string, TraceEvent[]>();
    const counts = { fault: 0, load: 0, free: 0, evict: 0 };
    const add = <K>(map: Map<K, TraceEvent[]>, key: K, event: TraceEvent) => {
        const events = map.get(key) ?? []; events.push(event); map.set(key, events);
    };
    for (const event of bucket?.events ?? []) {
        if (event.seq > seq) continue;
        if (event.kind >= 12 && event.kind <= 17 && event.value !== 0xffffffff) add(frames, event.value, event);
        if ([11, 12, 13, 14, 15, 16, 19, 20].includes(event.kind)) add(pages, `${event.tid}:${event.state}`, event);
        if (event.kind === 11) counts.fault++;
        if (event.kind === 13) counts.load++;
        if (event.kind === 14) counts.free++;
        if (event.kind === 15) counts.evict++;
    }
    return { frames, pages, counts, incomplete: Boolean(bucket?.incomplete || (tick !== null && model.retiredEventTick !== null
        && BigInt(tick) <= BigInt(model.retiredEventTick))) };
}
export function activityClasses(events: TraceEvent[] = []) {
    const kinds = new Set(events.map(event => event.kind));
    return `${kinds.has(13) ? "tick-loaded" : ""} ${kinds.has(14) || kinds.has(20) ? "tick-freed" : ""} ${kinds.has(11) ? "tick-fault" : ""} ${kinds.has(15) ? "tick-evicted" : ""}`;
}
export const activitySequence = (events: TraceEvent[] = []) => events.map(event => memoryActions[event.kind]).join(" → ");

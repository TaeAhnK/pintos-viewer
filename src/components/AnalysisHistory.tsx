import type { TimePoint } from "../emulator/AnalysisTimeline";

export function AnalysisHistory({ points, point, onChange }: {
    points: TimePoint[]; point: TimePoint | null; onChange: (seq: number | null) => void;
}) {
    const ticks = [...new Set(points.map(item => item.tick))];
    const tick = point?.tick ?? ticks[ticks.length - 1];
    const index = tick === undefined ? -1 : ticks.indexOf(tick);
    const chooseTick = (value: string) => {
        const target = [...points].reverse().find(item => BigInt(item.tick) <= BigInt(value));
        if (target) onChange(target.seq);
    };
    return <div className="memory-history analysis-history" aria-label="공통 실행 기록">
        <button onClick={() => chooseTick(ticks[index - 1])} disabled={index <= 0} aria-label="이전 기록 tick">‹</button>
        <input id="analysis-history" type="range" aria-label="CPU·메모리·디스크 공통 시점" min={ticks[0] ?? "0"}
            max={ticks[ticks.length - 1] ?? "0"} value={tick ?? "0"} disabled={!points.length}
            onChange={event => chooseTick(event.target.value)} />
        <button onClick={() => chooseTick(ticks[index + 1])} disabled={index >= ticks.length - 1} aria-label="다음 기록 tick">›</button>
        <button className={point === null ? "following" : ""} onClick={() => onChange(null)}>최근</button>
        <span className="memory-time">{tick === undefined ? "" : `tick ${tick}`}</span>
    </div>;
}

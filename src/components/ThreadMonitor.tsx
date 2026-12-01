import { Fragment, memo, useEffect, useId, useMemo, useState } from "react";
import type { MachineStatus } from "../emulator/PintosMachine";
import type { CpuSegment, ThreadObservation, TraceModel } from "../emulator/TraceState";

import { cpuActivity } from "../emulator/CpuActivity";

const stateNames = ["실행", "준비", "대기", "종료 대기"];
const colors = ["#2563eb", "#9333ea", "#0891b2", "#c2410c", "#be185d", "#047857", "#854d0e", "#4338ca"];
const color = (tid: number, idle = false) => idle ? "#64748b" : colors[(tid - 1) % colors.length];
const stateName = (state: number | null) => state === null ? "미확인" : stateNames[state];
const integrityNames = { waiting: "", initializing: "", valid: "",
    incomplete: "불완전한 기록", unsupported: "모니터링 정보 없음", error: "추적 오류" };

function segmentDescription(segment: CpuSegment, live: boolean) {
    return `ID ${segment.tid} · 시작 tick ${segment.startTick} · `
        + (segment.endTick === null ? live ? "실행 구간 진행 중 · 마지막 관측까지만 표시" : "끝 시각 미확인"
            : `끝 tick ${segment.endTick} · ${BigInt(segment.endTick) - BigInt(segment.startTick)}틱`);
}

export const ThreadMonitor = memo(function ThreadMonitor({ model: endModel, activityModel, scheduler, status, historical }: {
    model: TraceModel; activityModel: TraceModel; scheduler: number; status: MachineStatus; historical: boolean;
}) {
    const arrowId = useId();
    const [stepSeq, setStepSeq] = useState<number | null>(null);
    useEffect(() => setStepSeq(null), [endModel.lastTick]);
    const steps = useMemo(() => cpuActivity(activityModel, endModel.lastTick), [activityModel, endModel.lastTick]);
    const step = steps.find(step => step.seq === stepSeq && step.scene);
    const model = step?.scene ? { ...endModel, ...step.scene, lastTick: endModel.lastTick } : endModel;
    const participants = new Set(steps.map(step => step.tid));
    const [selectedTid, setSelectedTid] = useState<number | null>(null);
    const [selectedSeq, setSelectedSeq] = useState<number | null>(null);
    const threads = useMemo(() => [...model.threads].sort((a, b) => a.tid - b.tid), [model.threads]);
    const byId = new Map(threads.map(thread => [thread.tid, thread]));
    const cpu = model.currentTid === null ? undefined : byId.get(model.currentTid);
    const selectedThread = selectedTid === null ? undefined : byId.get(selectedTid);
    const segments = useMemo(() => model.openSegment ? [...model.segments, model.openSegment] : model.segments,
        [model.segments, model.openSegment]);
    const segmentsByTid = useMemo(() => {
        const groups = new Map<number, CpuSegment[]>();
        for (const segment of segments) {
            const group = groups.get(segment.tid);
            if (group) group.push(segment);
            else groups.set(segment.tid, [segment]);
        }
        return groups;
    }, [segments]);
    const selectedSegment = segments.find(segment => segment.startSeq === selectedSeq);
    const rows = [...new Set([...threads.map(thread => thread.tid), ...segments.map(segment => segment.tid)])].sort((a, b) => a - b);
    const starts = segments.map(segment => BigInt(segment.startTick));
    const first = starts.length ? starts.reduce((a, b) => a < b ? a : b) : null;
    const last = model.lastTick === null ? first : BigInt(model.lastTick);
    const span = first !== null && last !== null ? last - first : 0n;
    // Subtract and scale as BigInt before converting bounded pixel coordinates.
    const x = (tick: string) => first === null || span === 0n ? 566
        : 176 + Number((BigInt(tick) - first) * 780000n / span) / 1000;
    const ticks = first === null || last === null ? [] : [...new Set(span === 0n ? [first.toString()]
        : Array.from({ length: 5 }, (_, index) => (first + span * BigInt(index) / 4n).toString()))];
    const paused = status === "paused";
    const showIntegrity = !["valid", "waiting", "initializing"].includes(model.integrity)
        && !(status === "stopped" && model.integrity === "incomplete");
    const live = model.openSegment !== null && (Boolean(step) || historical || model.source === "active") && model.integrity === "valid";

    function selectThread(tid: number) { setSelectedTid(tid); setSelectedSeq(null); }
    function card(thread: ThreadObservation) {
        return <button key={thread.tid} className={`thread-card ${participants.has(thread.tid) ? "tick-ran" : ""} ${selectedTid === thread.tid ? "selected" : ""}`}
            style={{ borderLeftColor: color(thread.tid, Boolean(thread.flags & 1)) }}
            data-tid={thread.tid} data-state={thread.knownState ?? "unknown"}
            title={`${thread.name} · ${stateName(thread.knownState)} · priority ${thread.priority}`}
            aria-pressed={selectedTid === thread.tid} onClick={() => selectThread(thread.tid)}>
            <span className="thread-number" style={{ borderColor: color(thread.tid, Boolean(thread.flags & 1)), color: color(thread.tid, Boolean(thread.flags & 1)) }}>{thread.tid}</span>
            <strong>{thread.name || `thread ${thread.tid}`}</strong>
        </button>;
    }
    function group(state: number | null, empty: string) {
        const items = threads.filter(thread => thread.knownState === state);
        return <div className="thread-cards">{items.length ? items.map(card) : <p className="empty-group">{empty}</p>}</div>;
    }

    return <section className="monitor" aria-label="스레드 상태와 CPU 사용 시간">
        {(paused || showIntegrity) && <div className="section-heading">
            <span id="monitor-integrity" className={`integrity ${model.integrity}`} data-state={model.integrity} title={model.reason}>
                {model.integrity === "valid" ? paused ? "일시정지" : null : integrityNames[model.integrity]}</span>
        </div>}
        {showIntegrity &&
            <p className="monitor-notice" role="status" title={model.reason}>{model.lost ? `기록 누락 · ${model.lost}개` : integrityNames[model.integrity]}</p>}
        <div className="state-board" id="state-board">
            <section className="state-lane"><h3>준비</h3>{group(1, "—")}</section>
            <div className="flow-arrow" aria-hidden="true"><span>선택</span>⟶</div>
            <section className="state-lane cpu-lane"><h3>실행 <small>CPU</small></h3>
                <div className="thread-cards">{cpu ? card(cpu) : <span className="empty-cpu" aria-label="실행자 미확인">—</span>}</div>


            </section>
            <div className="flow-arrow" aria-hidden="true"><span>대기</span>⟶</div>
            <section className="state-lane"><h3>대기</h3>{group(2, "—")}</section>
        </div>
        {steps.length > 0 && <div className="cpu-tick-order" aria-label={`tick ${endModel.lastTick}의 CPU 실행 순서`}>
            {steps.map((item, index) => <Fragment key={item.seq}>
                {index > 0 && <span className="cpu-order-arrow" aria-hidden="true">→</span>}
                <button className="cpu-step" data-tid={item.tid} data-step-seq={item.seq}
                    aria-label={`${item.name} · 스레드 ${item.tid} 실행 순간`}
                    aria-pressed={step?.seq === item.seq} disabled={!item.scene}
                    title={`${item.name}${item.scene ? "" : " · 해당 순간의 상태 기록 없음"}`}
                    style={{ color: color(item.tid, Boolean(item.flags & 1)) }} onClick={() => setStepSeq(item.seq)}>{item.tid}</button>
            </Fragment>)}
            <button className="cpu-step-reset" aria-label="tick 마지막 상태로 돌아가기" title="tick 마지막 상태"
                aria-pressed={!step} onClick={() => setStepSeq(null)}>↺</button>
        </div>}
        <div className="return-paths" aria-label="실행에서 준비로 양보, 대기에서 준비로 깨움"><svg viewBox="0 0 1000 112" preserveAspectRatio="none" aria-hidden="true">
            <defs><marker id={arrowId} viewBox="0 0 10 10" refX="8" refY="5" markerUnits="userSpaceOnUse" markerWidth="10" markerHeight="10" orient="auto-start-reverse"><path d="M3 2 L8 5 L3 8" /></marker></defs>
            <path d="M500 4 V35 Q500 45 490 45 H180 Q160 45 160 25 V4" markerEnd={`url(#${arrowId})`} />
            <path d="M840 4 V85 Q840 95 830 95 H180 Q160 95 160 75 V60" markerEnd={`url(#${arrowId})`} />
        </svg><span className="yield-label">양보</span><span className="wake-label">깨움</span></div>
        <div className="secondary-lanes">
            {threads.some(thread => thread.knownState === 3) && <section><h3>종료 대기</h3>{group(3, "")}</section>}
            {threads.some(thread => thread.knownState === null) && <section><h3>미확인</h3>{group(null, "")}</section>}
        </div>
        <div className="section-heading timeline-heading"><h3>CPU 사용 시간</h3><span>tick</span></div>
        {first === null ? <div className="timeline-empty" aria-label="실행 이력 대기">—</div> :
            <div className="timeline-scroll" tabIndex={0} aria-label="스레드별 CPU 실행 이력. 세로와 가로로 스크롤할 수 있습니다.">
                <svg id="cpu-timeline" viewBox={`0 0 1000 ${60 + rows.length * 38}`} role="group" aria-label="게스트 틱 기준 CPU 실행 타임라인">
                    {ticks.map(tick => <g key={tick} className="tick-grid"><line x1={x(tick)} x2={x(tick)} y1={32} y2={48 + rows.length * 38} />
                        <text x={x(tick)} y={22} textAnchor="middle">{tick}</text></g>)}
                    {rows.map((tid, index) => {
                        const y = 54 + index * 38;
                        const thread = byId.get(tid);
                        return <g key={tid} className={selectedTid === tid ? "timeline-row selected-row" : "timeline-row"}>
                            <rect x={0} y={y - 17} width={1000} height={34} className="row-background" />
                            <text x={12} y={y + 4} className="row-label">{thread ? (thread.name.length > 14 ? `${thread.name.slice(0, 13)}…` : thread.name) : `thread ${tid}`} · {tid}</text>
                            <line x1={176} x2={956} y1={y} y2={y} className="row-track" />
                            {(segmentsByTid.get(tid) ?? []).map(segment => {
                                const isOpen = live && segment === model.openSegment;
                                const endTick = segment.endTick ?? (isOpen ? model.lastTick : null);
                                const left = x(segment.startTick), right = endTick === null ? left : x(endTick);
                                const description = segmentDescription(segment, isOpen);
                                const selected = selectedSeq === segment.startSeq;
                                return <g key={segment.startSeq} className={`cpu-segment ${selected ? "chosen" : ""}`}
                                    data-start-seq={segment.startSeq} data-tid={tid}
                                    data-kind={isOpen ? "open" : endTick === null ? "uncertain" : endTick === segment.startTick ? "point" : "interval"}
                                    role="button" tabIndex={0} aria-label={description} aria-pressed={selected}
                                    onClick={() => { setSelectedTid(tid); setSelectedSeq(segment.startSeq); }}
                                    onKeyDown={event => { if (event.key === "Enter" || event.key === " ") {
                                        event.preventDefault(); setSelectedTid(tid); setSelectedSeq(segment.startSeq);
                                    } }} style={{ color: color(tid, Boolean(thread?.flags && thread.flags & 1)) }}>
                                    <title>{description}</title>
                                    <rect x={left - 5} y={y - 14} width={Math.max(10, right - left + 10)} height={28} className="segment-hit" />
                                    {endTick === null ? <path d={`M${left},${y - 7} l7,7 -7,7 -7,-7 Z`} className="uncertain-mark" />
                                        : right === left ? <circle cx={left} cy={y} r={4} className="segment-fill" />
                                        : <rect x={left} y={y - 8} width={right - left} height={16} rx={3} className="segment-fill" />}
                                    {isOpen && <line x1={right} x2={right} y1={y - 12} y2={y + 12} className="open-end" />}
                                </g>;
                            })}
                        </g>;
                    })}
                </svg>
            </div>}
        {(selectedSegment || selectedThread) && <div className="selection-detail" id="selection-detail" aria-live="polite">
            {selectedSegment ? <p>{byId.get(selectedSegment.tid)?.name ?? `thread ${selectedSegment.tid}`} · {selectedSegment.startTick} → {selectedSegment.endTick ?? "?"} ticks
</p>
                : selectedThread && <p>{selectedThread.name} · {stateName(selectedThread.knownState)}
                    <span className="detail-secondary">priority {selectedThread.priority}{Boolean(scheduler & 3) && ` · nice ${selectedThread.nice}`}
                        {Boolean(scheduler & 2) && ` · vruntime ${selectedThread.vruntime}`}</span></p>}
        </div>}
    </section>;
});

import { memo, useMemo, useState } from "react";
import type { MachineStatus } from "../emulator/PintosMachine";
import type { MemoryModel } from "../emulator/MemoryState";

import { activityClasses, activitySequence, memoryActivity } from "../emulator/MemoryActivity";

export const MemoryMonitor = memo(function MemoryMonitor({ model, status, tick, seq }: {
    model: MemoryModel; status: MachineStatus; tick: string | null; seq?: number;
}) {
    const [selection, setSelection] = useState<{ type: "frame"; pfn: number } | { type: "page"; tid: number; page: number } | null>(null);
    const stoppedIncomplete = status === "stopped" && model.status === "incomplete";
    const frames = model.frames;
    const pages = useMemo(() => model.pages.slice().sort((a, b) => a.tid - b.tid || a.page - b.page), [model.pages]);
    const processes = useMemo(() => [...new Set(pages.map(page => page.tid))], [pages]);
    const activity = memoryActivity(model, tick, seq);
    const selectedEvents = selection?.type === "frame" ? activity.frames.get(selection.pfn)
        : selection?.type === "page" ? activity.pages.get(`${selection.tid}:${selection.page}`) : undefined;
    const selectedExists = selection?.type === "frame" ? frames.some(cell => cell.pfn === selection.pfn)
        : selection?.type === "page" && pages.some(page => page.tid === selection.tid && page.page === selection.page);
    const selectedLabel = selection?.type === "frame" ? `frame ${selection.pfn}`
        : selection?.type === "page" ? `프로세스 ${selection.tid} · 0x${selection.page.toString(16)}` : "";

    return <section className="monitor memory-monitor" aria-label="RAM과 가상 메모리">
        {!["waiting", "ready"].includes(model.status) && !stoppedIncomplete && <div className="section-heading">
            <span className="integrity" id="memory-status" data-state={model.status}>{{ waiting: "", ready: "", incomplete: "일부 미확인", unsupported: "VM 기록 없음", error: "기록 오류" }[model.status]}</span></div>}
        <div className="memory-toolbar tick-activity" aria-label="선택한 tick의 메모리 변화">
            <span className="fault-key">폴트 {activity.counts.fault}</span>
            <span className="load-key">적재 {activity.counts.load}</span>
            <span className="free-key">해제 {activity.counts.free}</span>
            {activity.counts.evict > 0 && <span className="evict-key">교체 {activity.counts.evict}</span>}
            {activity.incomplete && !stoppedIncomplete && <span className="integrity">일부 변화 미확인</span>}
        </div>
        <div className="memory-panes"><section>
        <div className="ram-label">RAM <span>사용자 프레임 · 4 KiB</span></div>
        <div className="ram-grid" id="ram-grid">
            {frames.map(cell => <button key={cell.pfn} data-pfn={cell.pfn} data-state={cell.state}
                className={`ram-frame ${cell.state} ${activityClasses(activity.frames.get(cell.pfn))} ${selection?.type === "frame" && selection.pfn === cell.pfn ? "selected" : ""}`}
                aria-label={`프레임 ${cell.pfn}: ${{ free: "비어 있음", filling: "적재 준비", loaded: "적재됨", unknown: "미확인" }[cell.state]}`}
                title={`frame ${cell.pfn}${cell.tid === null ? "" : ` · thread ${cell.tid}`}\n${activitySequence(activity.frames.get(cell.pfn))}`}
                onClick={() => setSelection({ type: "frame", pfn: cell.pfn })} />)}
            {!frames.length && <span className="memory-placeholder">—</span>}
        </div>
        </section><section>
            <div className="ram-label">VM <span>가상 페이지 · 4 KiB</span>{processes.length > 0 && <span className="vm-owner" title={`프로세스 ${processes.join(" · ")}`}>프로세스 {processes.join(" · ")}</span>}</div>
            <div className="vm-processes" id="vm-pages">
                {processes.map(tid => <div key={tid} className="vm-process">
                    <div className="vm-grid">{pages.filter(page => page.tid === tid).map(page =>
                        <button key={page.page} className={`vm-page ${page.state} ${activityClasses(activity.pages.get(`${tid}:${page.page}`))} ${selection?.type === "page" && selection.tid === tid && selection.page === page.page ? "selected" : ""}`}
                            data-page={page.page} data-owner={tid} data-state={page.state}
                            title={`0x${page.page.toString(16)} · ${page.state}\n${activitySequence(activity.pages.get(`${tid}:${page.page}`))}`}
                            onClick={() => setSelection({ type: "page", tid, page: page.page })}
                            aria-label={`프로세스 ${tid} 페이지 0x${page.page.toString(16)} ${page.state}`} />)}</div></div>)}
                {!pages.length && <span className="memory-placeholder">—</span>}
            </div>
        </section></div>
        <div className="memory-legend"><span><i className="free" />미적재</span><span><i className="vm-swapped" />스왑</span>
            <span><i className="free" />빈 칸</span><span><i className="filling" />확보</span>
            <span><i className="loaded" />적재</span><span><i className="tick-release-key" />해제</span><span className="fault-key">● 폴트</span><span className="evict-key"><i className="tick-evict-key" />교체</span>
            {model.status === "incomplete" && !stoppedIncomplete && <span>? 미확인</span>}</div>
        {selectedExists && <div className="selection-detail" id="memory-selection" aria-live="polite">{selectedLabel}
            <span className="detail-secondary">{activitySequence(selectedEvents) || "변화 없음"}</span></div>}
    </section>;
});

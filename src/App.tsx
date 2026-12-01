import { useEffect, useMemo, useRef, useState } from "react";
import { PintosMachine, type MachineStatus } from "./emulator/PintosMachine";


import { emptyModel, TraceState, type TraceModel } from "./emulator/TraceState";

import { ThreadMonitor } from "./components/ThreadMonitor";

import { emptyMemory, MemoryState, type MemoryModel } from "./emulator/MemoryState";
import { MemoryMonitor } from "./components/MemoryMonitor";

import { emptyFiles, FileState, type FileModel } from "./emulator/FileState";
import { DiskMonitor } from "./components/DiskMonitor";

import { analysisAt, cursorPoint, timelinePoints } from "./emulator/AnalysisTimeline";
import { AnalysisHistory } from "./components/AnalysisHistory";

const labels: Record<MachineStatus, string> = {
    idle: "실행 대기", loading: "에뮬레이터와 이미지를 불러오는 중",
    running: "Pintos 실행 중", pausing: "일시정지 중", paused: "일시정지됨",
    completed: "실행 완료", resuming: "재개 중", stopping: "종료 중", stopped: "종료됨", error: "실행 오류",
};

export default function App() {
    const screen = useRef<HTMLDivElement>(null);
    const machine = useRef<PintosMachine | null>(null);
    const [status, setStatus] = useState<MachineStatus>("idle");
    const [error, setError] = useState("");
    const [scheduler, setScheduler] = useState(0);
    const [model, setModel] = useState<TraceModel>(emptyModel);
    const [historySeq, setHistorySeq] = useState<number | null>(null);
    const [session, setSession] = useState(0);
    const [demo, setDemo] = useState<"threads" | "memory" | "disk">("memory");
    const [memory, setMemory] = useState<MemoryModel>(emptyMemory);
    const [files, setFiles] = useState<FileModel>(emptyFiles);

    useEffect(() => () => {
        const instance = machine.current;
        machine.current = null;
        void instance?.destroy().catch(console.error);
    }, []);

    async function boot(runDemo = false) {
        const previous = machine.current;
        if (previous && !["stopped", "completed", "error"].includes(previous.status)) return;
        setStatus("loading");
        await previous?.destroy();
        setSession(value => value + 1);
        setHistorySeq(null);
        setScheduler(0);
        setModel(emptyModel());
        const stateModel = new TraceState();
        const memoryState = new MemoryState();
        const fileState = new FileState();
        setFiles(emptyFiles());
        setMemory(emptyMemory());
        setError("");
        const instance = new PintosMachine(screen.current!, {
            onStatus(state, message) {
                if (machine.current !== instance) return;
                setStatus(state);
                setError(message ?? "");
            },
            onTrace(snapshot) {
                if (machine.current !== instance) return;
                setScheduler(snapshot.scheduler);
                setModel(stateModel.consume(snapshot));
                setMemory(memoryState.consume(snapshot));
                setFiles(fileState.consume(snapshot));
            },
            onSerial() {},
            onShellReady() {},
        }, "pintos-shell");
        machine.current = instance;
        if (runDemo) instance.runDemo();
        await instance.start();
    }

    const points = useMemo(() => timelinePoints(model, memory, files), [model, memory, files]);
    const point = cursorPoint(points, historySeq);
    const view = analysisAt(model, memory, files, point);

    const canStart = status === "idle" || status === "stopped" || status === "completed" || status === "error";
    const canStop = status === "loading" || status === "running" || status === "paused";

    return (
        <main>
            <header className="page-header"><h1>Pintos</h1></header>
            <div className="controls" aria-label="실행 제어">
                <button id="start" disabled={!canStart} onClick={() => void boot()}>실행</button>
                <button id="run-demo" title="셸 명령: demo"
                    disabled={!canStart} onClick={() => void boot(true)}>테스트 진행</button>
                <button id="pause" disabled={status !== "running"}
                    onClick={() => void machine.current?.pause()}>일시정지</button>
                <button id="resume" disabled={status !== "paused"}
                    onClick={() => void machine.current?.resume()}>재개</button>
                <button id="stop" disabled={!canStop}
                    onClick={() => void machine.current?.stop()}>종료</button>
            </div>
            <p id="status" className="runner-status" role="status" data-state={status}>
                {labels[status]}{error && `: ${error}`}
            </p>
            <section className="os-panel" aria-label="Pintos 화면">
            <p id="input-help" className="screen-help">화면을 클릭하면 키보드 입력을 전달합니다. Tab으로 화면을 벗어날 수 있습니다.</p>
            <div id="screen" ref={screen} tabIndex={0} aria-label="Pintos VGA 화면"
                aria-describedby="input-help"
                onPointerDown={(event) => event.currentTarget.focus()}
                onKeyDownCapture={(event) => {
                    if (event.key === "Tab") machine.current?.setInputEnabled(false);
                }}
                onFocus={() => machine.current?.setInputEnabled(true)}
                onBlur={() => machine.current?.setInputEnabled(false)} />
            </section>
            <AnalysisHistory points={points} point={point} onChange={setHistorySeq} />
            <div className="demo-tabs" aria-label="학습 주제">
                <button aria-pressed={demo === "threads"} onClick={() => setDemo("threads")}>CPU</button>
                <button aria-pressed={demo === "memory"} onClick={() => setDemo("memory")}>메모리</button>
                <button aria-pressed={demo === "disk"} onClick={() => setDemo("disk")}>디스크</button>
            </div>
            {demo === "memory" ? <MemoryMonitor key={session} model={view.memory} status={status} tick={point?.tick ?? model.lastTick} seq={point?.seq} />
                : demo === "disk" ? <DiskMonitor model={view.files} />
                : <ThreadMonitor key={session} model={view.cpu} activityModel={model} historical={point !== null} scheduler={scheduler} status={status} />}
            <p className="credits"><a href={`${import.meta.env.BASE_URL}vendor/v86/NOTICE.md`}>
                v86·BIOS 출처와 라이선스
            </a></p>
        </main>
    );
}

import { memo, useMemo } from "react";
import { filePath, type FileModel } from "../emulator/FileState";
export const DiskMonitor = memo(function DiskMonitor({ model }: { model: FileModel }) {
    const files = useMemo(() => {
        const byId = new Map(model.files.map(file => [file.inode, file]));
        return model.files.map(file => ({ ...file, path: filePath(file, byId, model.root) }))
            .sort((a, b) => a.path.localeCompare(b.path));
    }, [model.files, model.root]);
    return <section className="monitor disk-monitor" aria-label="디스크 파일 목록">
        {!["waiting", "collecting", "ready"].includes(model.status) && <div className="section-heading"><span className="integrity" id="disk-status" data-state={model.status}>
            {{ waiting: "", collecting: "", ready: "", incomplete: "일부 미확인", unsupported: "파일 기록 없음", error: "기록 오류" }[model.status]}</span></div>}
        <table className="file-list"><thead><tr><th>파일</th><th>크기</th></tr></thead><tbody>
            {files.map(file => <tr key={file.inode} data-inode={file.inode} data-path={file.path}>
                <td><span className={file.directory ? "file-icon folder" : "file-icon"} aria-hidden="true" />{file.path}{file.directory && "/"}</td>
                <td>{file.directory ? "—" : `${file.size.toLocaleString()} B`}</td></tr>)}
            {!files.length && <tr><td colSpan={2} className="file-empty">{model.status === "ready" ? "빈 디렉터리" : "—"}</td></tr>}
        </tbody></table>
        {model.lost > 0 && <p className="retention-note">유실 {model.lost}개</p>}
    </section>;
});

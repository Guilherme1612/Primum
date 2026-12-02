import type { DiffFile, ThreadDiff } from '@primum/server/files-view';

const statusNames: Record<DiffFile['status'], string> = { added: 'Added', modified: 'Changed', deleted: 'Deleted', renamed: 'Renamed' };

export function DiffView({ diff }: { diff: ThreadDiff | { problem: string } | null }) {
  if (diff === null) return <div className="empty-row">Reading the diff…</div>;
  if ('problem' in diff) {
    return (
      <p className="refusal files-note" role="alert">
        {diff.problem}
      </p>
    );
  }
  if (diff.files.length === 0) {
    return (
      <div className="empty">
        <p>No changes against {diff.base}.</p>
      </div>
    );
  }
  return (
    <div className="diff" role="region" aria-label={`Changes against ${diff.base}`}>
      {diff.files.map((file) => (
        <section key={file.path} className="diff-file" aria-label={file.path}>
          <header className="diff-head">
            <span className={`diff-status ${file.status}`}>{statusNames[file.status]}</span>
            <span className="mono">{file.oldPath === null ? file.path : `${file.oldPath} → ${file.path}`}</span>
          </header>
          {file.note && <div className="empty-row">{file.note}</div>}
          {file.hunks.map((hunk, index) => (
            <div key={index} className="hunk mono">
              <div className="hunk-head">{hunk.header}</div>
              {hunk.lines.map((line, at) =>
                line.kind === 'added' ? (
                  <ins key={at} className="dl added">
                    {line.text}
                  </ins>
                ) : line.kind === 'removed' ? (
                  <del key={at} className="dl removed">
                    {line.text}
                  </del>
                ) : (
                  <div key={at} className="dl">
                    {line.text}
                  </div>
                ),
              )}
            </div>
          ))}
        </section>
      ))}
    </div>
  );
}

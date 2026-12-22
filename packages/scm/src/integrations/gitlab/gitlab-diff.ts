export function isCompleteUnifiedDiff(patch: string): boolean {
    let oldRemaining = 0;
    let newRemaining = 0;
    let sawHunk = false;
    for (const line of patch.split('\n')) {
        const header = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/u.exec(line);
        if (header !== null) {
            if (oldRemaining !== 0 || newRemaining !== 0) return false;
            oldRemaining = Number(header[1] ?? 1);
            newRemaining = Number(header[2] ?? 1);
            sawHunk = true;
            continue;
        }
        if (line.startsWith('\\ No newline at end of file')) continue;
        if (oldRemaining === 0 && newRemaining === 0) continue;
        if (line.startsWith(' ')) { oldRemaining--; newRemaining--; }
        else if (line.startsWith('-')) oldRemaining--;
        else if (line.startsWith('+')) newRemaining--;
        else return false;
        if (oldRemaining < 0 || newRemaining < 0) return false;
    }
    return sawHunk && oldRemaining === 0 && newRemaining === 0;
}

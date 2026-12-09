/** 触发浏览器下载。 */
export function downloadBytes(filename: string, data: Uint8Array, mime = 'application/octet-stream'): void {
  const blob = new Blob([new Uint8Array(data)], { type: mime });
  downloadBlob(filename, blob);
}

export function downloadText(filename: string, text: string, mime = 'text/plain;charset=utf-8'): void {
  downloadBlob(filename, new Blob([text], { type: mime }));
}

function downloadBlob(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  // 1 s 后释放对象 URL
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function timeStamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}

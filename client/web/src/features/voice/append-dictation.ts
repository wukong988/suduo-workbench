/**
 * 把转写出来的文字接到输入框已有内容后面（需求：语音输入 R4，原有文字保留）：
 * 空的直接放；两边都是英文字母或数字时中间补一个空格，中文直接接上。
 */
export function appendDictation(current: string, addition: string): string {
  if (current.trim() === "") return addition;
  if (/\s$/u.test(current)) return current + addition;
  return /[A-Za-z0-9]$/u.test(current) && /^[A-Za-z0-9]/u.test(addition) ? `${current} ${addition}` : current + addition;
}

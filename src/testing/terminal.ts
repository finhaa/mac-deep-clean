/** Makes stdin look like a terminal, or not, for the commands that prompt. */
export function setTerminal(isTTY: boolean): void {
  Object.defineProperty(process.stdin, 'isTTY', { value: isTTY, configurable: true });
}

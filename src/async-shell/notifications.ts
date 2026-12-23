import type { AsyncShellNotifyFrame } from './protocol.ts';

const MAX_ENTRIES = 8;
const TIMES_PER_END = 4;

interface Entry {
  readonly key: string | undefined;
  readonly message: string;
  readonly times: string[] | undefined;
  count: number;
}

/** One Job's pending batch. The owner detaches the entire batch at handoff. */
export class ShellNotifications {
  readonly #entries: Entry[] = [];
  #omitted = 0;

  add({ message = 'Job requested attention.', key, time = false }: AsyncShellNotifyFrame, now: number): void {
    const tail = this.#entries.at(-1);
    if (key !== undefined) {
      // Replacement takes the latest event's position, not the original slot.
      const index = this.#entries.findIndex(entry => entry.key === key);
      if (index >= 0) this.#entries.splice(index, 1);
    } else if (tail && tail.key === undefined && tail.message === message && !!tail.times === time) {
      tail.count++;
      if (tail.times) {
        if (tail.times.length === TIMES_PER_END * 2) tail.times.splice(TIMES_PER_END, 1);
        tail.times.push(timeLabel(now));
      }
      return;
    }
    if (this.#entries.length === MAX_ENTRIES) {
      this.#entries.shift();
      this.#omitted++;
    }
    this.#entries.push({ key, message, times: time ? [timeLabel(now)] : undefined, count: 1 });
  }

  render(id: string): string {
    const lines = [`Job ${id} notifications:`, ''];
    if (this.#omitted) lines.push(`[${this.#omitted} earlier notifications omitted]`);
    for (const entry of this.#entries) {
      const label = metadata(entry);
      const body = entry.message.replace(/\r\n?|\n|\u2028|\u2029/g, '\n  ');
      lines.push(label ? `[${label}] ${body}` : body);
    }
    return lines.join('\n');
  }
}

function timeLabel(now: number): string {
  const date = new Date(now);
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map(n => String(n).padStart(2, '0')).join(':');
}

function metadata({ key, times, count }: Entry): string | undefined {
  if (key !== undefined) return times ? `${key}; ${times[0]}` : key;
  if (!times) return count > 1 ? `×${count}` : undefined;
  if (count === times.length) return times.join(', ');
  return `${times.slice(0, TIMES_PER_END).join(', ')}, …, ${times.slice(TIMES_PER_END).join(', ')}; ×${count}`;
}

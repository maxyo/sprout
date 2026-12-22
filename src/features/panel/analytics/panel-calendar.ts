import {BadRequestException} from '@nestjs/common';

export function calendarDays(from: string, to: string, timezone: string): {day: string; from: string; to: string}[] {
    let formatter: Intl.DateTimeFormat;
    try { formatter = new Intl.DateTimeFormat('en-CA', {timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit'}); }
    catch { throw new BadRequestException('Неизвестный часовой пояс.'); }
    const dayAt = (value: number): string => formatter.format(new Date(value));
    const first = dayAt(Date.parse(from));
    const last = dayAt(Date.parse(to) - 1);
    const midnight = (day: string): number => {
        const nominal = Date.parse(`${day}T00:00:00Z`);
        let low = nominal - 36 * 3600000;
        let high = nominal + 36 * 3600000;
        while (low < high) {
            const middle = Math.floor((low + high) / 2);
            if (dayAt(middle) < day) low = middle + 1;
            else high = middle;
        }
        return low;
    };
    const result: {day: string; from: string; to: string}[] = [];
    for (let day = first; day <= last;) {
        const next = new Date(Date.parse(`${day}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
        const start = Math.max(midnight(day), Date.parse(from));
        const end = Math.min(midnight(next), Date.parse(to));
        if (start < end) result.push({day, from: new Date(start).toISOString(), to: new Date(end).toISOString()});
        day = next;
    }
    return result;
}

import {z} from 'zod';

export const IanaTimeZoneSchema = z.string()
    .trim()
    .min(1)
    .max(128)
    .refine(isIanaTimeZone, 'Invalid IANA timezone.');

export type IanaTimeZone = z.infer<typeof IanaTimeZoneSchema>;

function isIanaTimeZone(value: string): boolean {
    try {
        new Intl.DateTimeFormat('en-US', {timeZone: value}).format();
        return true;
    } catch {
        return false;
    }
}

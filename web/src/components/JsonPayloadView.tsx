import {useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import {z} from 'zod';
import {PanelGetRunPayload200} from '../api/generated/models';
import {Alert, Button, Space} from '../ui';
import {JsonView} from './common';

type Page = z.infer<typeof PanelGetRunPayload200>;
type Range = {offset: number; digest?: string};

export function JsonPayloadView({value, sourceId, omitted = false, loadPage}: {
    value: unknown;
    sourceId: string;
    omitted?: boolean;
    loadPage: (range: Range) => Promise<Page>;
}) {
    const [range, setRange] = useState<Range | null>(null);
    const [previous, setPrevious] = useState<number[]>([]);
    const query = useQuery({queryKey: ['json-payload', sourceId, range], queryFn: () => loadPage(range ?? {offset: 0}), enabled: range !== null});
    let initial: Page | undefined;
    let unavailableBytes: number | undefined;
    if (typeof value === 'string') {
        try {
            const envelope = z.object({$sproutJsonPage: PanelGetRunPayload200}).safeParse(JSON.parse(value) as unknown);
            if (envelope.success) initial = envelope.data.$sproutJsonPage;
            const unavailable = z.object({$sproutPayloadUnavailable: z.object({reason: z.literal('size_limit'), totalBytes: z.number()})}).safeParse(JSON.parse(value) as unknown);
            if (unavailable.success) unavailableBytes = unavailable.data.$sproutPayloadUnavailable.totalBytes;
        } catch { /* Plain text is also a supported display value. */ }
    }
    const page = range === null ? initial : query.data;
    const restart = () => {setPrevious([]); setRange({offset: 0});};
    if (unavailableBytes !== undefined) return <Alert type="warning" title="Результат слишком большой для просмотра" description={`${unavailableBytes.toLocaleString('ru-RU')} байт. Предел просмотра — 16 МиБ.`}/>;
    return <>
        {query.error && <Alert type="error" title="Не удалось прочитать часть результата" description={query.error.message} action={<Button onClick={restart}>С начала</Button>}/>}
        {omitted && range === null && <Alert type="info" title="Большое содержимое загружается отдельно" action={<Button onClick={restart}>Открыть содержимое</Button>}/>}
        {page && !page.complete && <Alert type="info" title="Показана часть большого результата" description={`${page.offset.toLocaleString('ru-RU')}–${(page.nextOffset ?? page.totalBytes).toLocaleString('ru-RU')} из ${page.totalBytes.toLocaleString('ru-RU')} байт`}/>}
        <JsonView value={page?.text ?? (omitted ? 'Содержимое ещё не загружено' : value)}/>
        {page && !page.complete && <Space>
            <Button disabled={previous.length === 0 || query.isFetching} onClick={() => {const offset = previous.at(-1) ?? 0; setPrevious(previous.slice(0, -1)); setRange({offset, digest: page.digest});}}>Предыдущая часть</Button>
            <Button disabled={page.nextOffset === null || query.isFetching} loading={query.isFetching} onClick={() => {if (page.nextOffset === null) return; setPrevious([...previous, page.offset]); setRange({offset: page.nextOffset, digest: page.digest});}}>Следующая часть</Button>
        </Space>}
    </>;
}

import {useEffect, useRef, useState} from 'react';
import cytoscape from 'cytoscape';
import type {ElementDefinition, StylesheetStyle} from 'cytoscape';
import {Alert, Button, Card, Empty, Select, Space, Table, Tag, useColorScheme} from '../ui';

export type MemoryGraphNode = {entity: string; id: string; data: Record<string, unknown>};
export type MemoryGraphNeighbor = {relation: string; direction: 'in' | 'out'; node: MemoryGraphNode;
    data?: Record<string, unknown>; evidenceStatus?: 'current' | 'historical' | 'unbound'};
const EMPTY_NEIGHBORS: MemoryGraphNeighbor[] = [];
const NODE_LIMIT = 500;
const EDGE_LIMIT = 1000;
const key = (node: MemoryGraphNode): string => JSON.stringify([node.entity, node.id]);
const EVIDENCE_LABELS = {current: 'Источник текущей версии', historical: 'Исторический источник', unbound: 'Связь с версией не установлена'} as const;
function evidenceStatus(neighbor: MemoryGraphNeighbor): MemoryGraphNeighbor['evidenceStatus'] {
    return neighbor.relation === 'evidencedBy' ? neighbor.evidenceStatus ?? 'unbound' : undefined;
}
function relationLabel(neighbor: MemoryGraphNeighbor): string {
    const status = evidenceStatus(neighbor);
    return status === undefined ? neighbor.relation : `${neighbor.relation} · ${EVIDENCE_LABELS[status]}`;
}

function fitGraph(cy: cytoscape.Core): void {
    cy.resize();
    cy.fit(undefined, 70);
    if (cy.zoom() > 1) cy.zoom(1);
    cy.center();
}

function graphStyles(container: HTMLElement): StylesheetStyle[] {
    const properties = getComputedStyle(container);
    const color = (name: string): string => properties.getPropertyValue(`--sprout-${name}`).trim();
    return [
        {selector: 'node', style: {label: 'data(label)', 'background-color': color('green'), color: color('text'), 'font-size': 13, 'text-wrap': 'wrap', 'text-max-width': '160px', 'text-valign': 'bottom', 'text-margin-y': 8, width: 28, height: 28}},
        {selector: 'node.focused', style: {'background-color': color('cyan') || color('green'), width: 38, height: 38, 'border-width': 4, 'border-color': color('green')}},
        {selector: 'edge', style: {label: 'data(label)', width: 1.5, 'line-color': color('muted'), 'target-arrow-color': color('muted'), 'target-arrow-shape': 'triangle', 'curve-style': 'bezier', color: color('text'), 'font-size': 12, 'text-background-color': color('surface'), 'text-background-opacity': 0.95, 'text-background-padding': '3px'}},
        {selector: 'edge.evidence-historical', style: {'line-style': 'dashed', opacity: 0.6}},
        {selector: 'edge.evidence-unbound', style: {'line-style': 'dotted'}},
    ];
}
export function memoryNodeLabel(node: MemoryGraphNode): string {
    const text = [node.data.title, node.data.name, node.data.summary, node.data.body, node.data.text].find(value => typeof value === 'string' && value.length > 0);
    return typeof text === 'string' ? text.slice(0, 80) : `${node.entity} · ${node.id.slice(0, 12)}`;
}

export function MemoryGraph({nodes, selected, neighbors, onSelect, scopeKey = '', truncated = false}: {
    nodes: MemoryGraphNode[]; selected?: MemoryGraphNode | null; neighbors?: MemoryGraphNeighbor[];
    onSelect: (node: MemoryGraphNode) => void; scopeKey?: string; truncated?: boolean;
}) {
    const {scheme} = useColorScheme();
    const container = useRef<HTMLDivElement>(null);
    const shell = useRef<HTMLDivElement>(null);
    const graph = useRef<cytoscape.Core | null>(null);
    const visible = useRef(new Map<string, MemoryGraphNode>());
    const reachedLimit = useRef(false);
    const awaitingInitialNeighborhood = useRef(true);
    const preserveViewport = useRef(false);
    const initialFocus = useRef<string | null>(null);
    const onSelectRef = useRef(onSelect);
    const [counts, setCounts] = useState({nodes: 0, edges: 0, limited: false});
    const [fullscreenError, setFullscreenError] = useState<string | null>(null);
    useEffect(() => {onSelectRef.current = onSelect;}, [onSelect]);
    useEffect(() => {
        if (container.current === null) return;
        const cy = cytoscape({container: container.current, elements: [], minZoom: 0.15, maxZoom: 4, style: graphStyles(container.current)});
        graph.current = cy;
        cy.on('dragpan pinchzoom scrollzoom', () => {preserveViewport.current = true;});
        cy.on('tap', 'node', (event: {target: {id(): string}}) => {
            const node = visible.current.get(event.target.id());
            if (node) onSelectRef.current(node);
        });
        const resize = new ResizeObserver(() => {cy.resize();});
        resize.observe(container.current);
        return () => {resize.disconnect(); cy.destroy(); graph.current = null;};
    }, []);
    useEffect(() => {
        visible.current.clear();
        reachedLimit.current = false;
        awaitingInitialNeighborhood.current = true;
        preserveViewport.current = false;
        initialFocus.current = null;
        graph.current?.elements().remove();
    }, [scopeKey]);
    useEffect(() => {
        const cy = graph.current;
        if (cy === null) return;
        const focus = selected ?? nodes.at(0);
        if (focus === undefined) return;
        const focusKey = key(focus);
        if (awaitingInitialNeighborhood.current && initialFocus.current !== null && initialFocus.current !== focusKey) {
            visible.current.clear();
            cy.elements().remove();
        }
        initialFocus.current = focusKey;
        const wasEmpty = cy.nodes().empty();
        const origin = cy.getElementById(focusKey);
        const center = origin.empty() ? {x: 0, y: 0} : origin.position();
        const candidates = [focus, ...(neighbors ?? EMPTY_NEIGHBORS).map(item => item.node)];
        const additions: ElementDefinition[] = [];
        let limited = false;
        candidates.forEach((node, index) => {
            const id = key(node);
            if (visible.current.has(id)) {visible.current.set(id, node); cy.getElementById(id).data('label', memoryNodeLabel(node)); return;}
            if (visible.current.size >= NODE_LIMIT) {limited = true; return;}
            visible.current.set(id, node);
            const angle = index * Math.PI * 2 / Math.max(1, candidates.length - 1);
            const radius = 190 + Math.floor(index / 14) * 70;
            additions.push({data: {id, label: memoryNodeLabel(node), entity: node.entity}, position: index === 0 ? center : {x: center.x + Math.cos(angle) * radius, y: center.y + Math.sin(angle) * radius}});
        });
        cy.add(additions);
        if (selected) for (const neighbor of neighbors ?? EMPTY_NEIGHBORS) {
            const source = neighbor.direction === 'out' ? key(selected) : key(neighbor.node);
            const target = neighbor.direction === 'out' ? key(neighbor.node) : key(selected);
            const id = JSON.stringify(['edge', source, neighbor.relation, target]);
            const status = evidenceStatus(neighbor);
            const existing = cy.getElementById(id);
            if (existing.nonempty()) {
                existing.data('label', relationLabel(neighbor));
                existing.removeClass('evidence-current evidence-historical evidence-unbound');
                if (status !== undefined) existing.addClass(`evidence-${status}`);
                continue;
            }
            if (cy.edges().length >= EDGE_LIMIT) {limited = true; break;}
            if (visible.current.has(source) && visible.current.has(target)) cy.add({data: {id, source, target, label: relationLabel(neighbor)},
                classes: status === undefined ? '' : `evidence-${status}`});
        }
        cy.nodes().removeClass('focused');
        cy.getElementById(key(focus)).addClass('focused');
        if (awaitingInitialNeighborhood.current && selected && neighbors !== undefined) {
            if (!preserveViewport.current) fitGraph(cy);
            awaitingInitialNeighborhood.current = false;
        } else if (wasEmpty && awaitingInitialNeighborhood.current && !preserveViewport.current) fitGraph(cy);
        reachedLimit.current ||= limited;
        setCounts({nodes: cy.nodes().length, edges: cy.edges().length, limited: reachedLimit.current});
    }, [nodes, selected, neighbors, scopeKey]);
    useEffect(() => {if (container.current !== null) graph.current?.style(graphStyles(container.current));}, [scheme]);
    return <div ref={shell} style={{background: 'var(--sprout-surface)', padding: 1}}><Card title="Связи памяти" extra={<Space wrap>
        <Button size="small" aria-label="Уменьшить граф" onClick={() => {preserveViewport.current = true; const cy = graph.current; if (cy) cy.zoom(cy.zoom() / 1.25);}}>−</Button>
        <Button size="small" aria-label="Увеличить граф" onClick={() => {preserveViewport.current = true; const cy = graph.current; if (cy) cy.zoom(cy.zoom() * 1.25);}}>+</Button>
        <Button size="small" onClick={() => {preserveViewport.current = true; if (graph.current) fitGraph(graph.current);}}>Вписать</Button>
        <Button size="small" onClick={() => {const action = document.fullscreenElement ? document.exitFullscreen() : shell.current?.requestFullscreen(); void action?.catch(() => {setFullscreenError('Полноэкранный режим недоступен в этом браузере.');});}}>На весь экран</Button>
    </Space>}>
        <Select showSearch={{optionFilterProp: 'label'}} aria-label="Центр графа памяти" placeholder="Выберите запись для исследования" style={{width: '100%', marginBottom: 12}} value={selected ? key(selected) : undefined} options={nodes.map(node => ({value: key(node), label: `${node.entity} · ${memoryNodeLabel(node)}`}))} onChange={id => {const node = nodes.find(candidate => key(candidate) === id); if (node) onSelect(node);}}/>
        <p className="muted small">Выберите узел, чтобы раскрыть его соседей. Уже раскрытые связи и положение графа сохраняются. Стрелка идёт от источника к цели, подпись на ней — тип отношения.</p>
        <Space wrap><Tag color="cyan">Выбранная запись</Tag><Tag color="green">Связанная запись</Tag><span>{counts.nodes} узлов / {NODE_LIMIT} · {counts.edges} связей / {EDGE_LIMIT}</span></Space>
        {neighbors?.some(item => item.relation === 'evidencedBy') && <p className="muted small">Исторические источники относятся к прежнему содержимому. Источник без установленной версии не считается подтверждением текущей записи.</p>}
        {(truncated || counts.limited) && <Alert type="warning" title="Граф показан частично" description="Достигнут лимит соседей или графа. Исследуйте отдельные записи; таблица ниже показывает связи выбранного узла."/>}
        {fullscreenError && <Alert type="info" title={fullscreenError}/>}
        {!nodes.length && !selected && <Empty description="В выбранной команде пока нет записей"/>}
        <div ref={container} data-scheme={scheme} style={{height: 'min(65vh, 620px)', minHeight: 360, width: '100%', background: 'var(--sprout-surface)'}} role="img" aria-label="Граф записей памяти. Выбор записи также доступен в таблице."/>
        <Table size="small" pagination={{pageSize: 10}} rowKey={item => JSON.stringify([item.relation, item.direction, key(item.node)])} dataSource={neighbors ?? EMPTY_NEIGHBORS} columns={[
            {title: 'Отношение', dataIndex: 'relation'}, {title: 'Направление', dataIndex: 'direction', render: value => value === 'out' ? 'От выбранной записи →' : '→ К выбранной записи'},
            {title: 'Запись', render: (_, item) => <Button type="link" onClick={() => {onSelect(item.node);}}>{memoryNodeLabel(item.node)}</Button>},
            {title: 'Привязка источника', render: (_, item) => {
                const status = evidenceStatus(item);
                return status === undefined ? '—' : <Tag color={status === 'current' ? 'green' : status === 'historical' ? 'default' : 'warning'}>{EVIDENCE_LABELS[status]}</Tag>;
            }},
        ]}/>
    </Card></div>;
}

import {useEffect, useMemo, useState} from 'react';
import type {ReactNode} from 'react';
import {Background, Controls, Handle, MiniMap, Position, ReactFlow, applyNodeChanges} from '@xyflow/react';
import type {Edge, Node, NodeProps} from '@xyflow/react';
import ELK from 'elkjs/lib/elk-api';
import elkWorkerUrl from 'elkjs/lib/elk-worker.min.js?url';
import {useColorScheme} from '../ui';
import {formatDuration, formatNumber} from './common';
import '@xyflow/react/dist/style.css';

export type GraphStep = {
    id: string;
    kind: string;
    dependencies: string[];
    status?: string;
    durationMs?: number | null;
    tokens?: number | null;
};
type GraphData = GraphStep & Record<string, unknown>;
type FlowNode = Node<GraphData>;
function StepNode({data, selected}: NodeProps<FlowNode>): ReactNode {
    return (
        <div className={`graph-node${selected ? ' selected' : ''}${data.status ? ` ${data.status}` : ''}`}>
            <Handle type="target" position={Position.Left} />
            <div className="node-kind">{data.kind}</div>
            <div className="node-name">{data.id}</div>
            {(data.durationMs != null || data.tokens != null) && (
                <div className="node-meta">
                    <span>{formatDuration(data.durationMs)}</span>
                    <span>{formatNumber(data.tokens)} ток.</span>
                </div>
            )}
            <Handle type="source" position={Position.Right} />
        </div>
    );
}
const nodeTypes = {step: StepNode};
export default function WorkflowGraph({
    steps,
    selectedId,
    onSelect,
    onConnect,
    onRemoveDependency,
}: {
    steps: GraphStep[];
    selectedId?: string;
    onSelect?: (id: string) => void;
    onConnect?: (source: string, target: string) => void;
    onRemoveDependency?: (source: string, target: string) => void;
}): ReactNode {
    const {scheme} = useColorScheme();
    const [nodes, setNodes] = useState<FlowNode[]>([]);
    const edges = useMemo<Edge[]>(
        () =>
            steps.flatMap((step) =>
                step.dependencies
                    .filter((source) => steps.some((item) => item.id === source))
                    .map((source) => ({
                        id: `${source}:${step.id}`,
                        source,
                        target: step.id,
                        type: 'smoothstep',
                        animated: step.status === 'started' || step.status === 'running',
                        style: {stroke: 'var(--sprout-green)', strokeWidth: 1.5},
                    })),
            ),
        [steps],
    );
    useEffect(() => {
        let active = true;
        const layout = new ELK({workerUrl: elkWorkerUrl});
        void layout
            .layout({
                id: 'root',
                layoutOptions: {
                    'elk.algorithm': 'layered',
                    'elk.direction': 'RIGHT',
                    'elk.layered.spacing.nodeNodeBetweenLayers': '70',
                    'elk.spacing.nodeNode': '35',
                },
                children: steps.map((step) => ({id: step.id, width: 230, height: 90})),
                edges: edges.map((edge) => ({id: edge.id, sources: [edge.source], targets: [edge.target]})),
            })
            .then((result) => {
                if (!active) return;
                setNodes(
                    steps.map((step) => {
                        const position = result.children?.find((child) => child.id === step.id);
                        return {
                            id: step.id,
                            type: 'step',
                            position: {x: position?.x ?? 0, y: position?.y ?? 0},
                            data: {...step},
                        };
                    }),
                );
            })
            .catch(() => {
                if (active)
                    setNodes(
                        steps.map((step, index) => ({
                            id: step.id,
                            type: 'step',
                            position: {x: (index % 3) * 290, y: Math.floor(index / 3) * 130},
                            data: {...step},
                        })),
                    );
            });
        return () => {
            active = false;
            layout.terminateWorker();
        };
    }, [steps, edges]);
    return (
        <ReactFlow
            nodes={nodes.map((node) => ({...node, selected: node.id === selectedId}))}
            edges={edges}
            nodeTypes={nodeTypes}
            onNodesChange={(changes) => {
                setNodes((current) => applyNodeChanges(changes, current));
            }}
            onNodeClick={(_, node) => onSelect?.(node.id)}
            onConnect={(connection) => {
                if (connection.source && connection.target) onConnect?.(connection.source, connection.target);
            }}
            onEdgeDoubleClick={(_, edge) => onRemoveDependency?.(edge.source, edge.target)}
            nodesConnectable={Boolean(onConnect)}
            edgesReconnectable={false}
            deleteKeyCode={null}
            fitView
            fitViewOptions={{padding: 0.25}}
            minZoom={0.15}
            maxZoom={1.6}
            colorMode={scheme}
            style={{background: 'var(--sprout-surface)'}}
        >
            <Background gap={22} size={1} color="var(--sprout-line)" bgColor="var(--sprout-surface)" />
            <Controls showInteractive={false} />
            <MiniMap zoomable pannable nodeColor="var(--sprout-green)" nodeStrokeColor="var(--sprout-cyan)" bgColor="var(--sprout-surface)" maskColor="color-mix(in srgb, var(--sprout-bg) 75%, transparent)" maskStrokeColor="var(--sprout-line)" />
        </ReactFlow>
    );
}

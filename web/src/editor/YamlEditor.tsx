import Editor, {loader} from '@monaco-editor/react';
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api';
import 'monaco-editor/esm/vs/basic-languages/yaml/yaml.contribution';
import {configureMonacoYaml} from 'monaco-yaml';
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';
import YamlWorker from './yaml.worker?worker';
import {useColorScheme} from '../ui';

(globalThis as typeof globalThis & {MonacoEnvironment: monaco.Environment}).MonacoEnvironment = {
    getWorker: (_moduleId, label) => (label === 'yaml' ? new YamlWorker() : new EditorWorker()),
};
loader.config({monaco});
configureMonacoYaml(monaco, {
    enableSchemaRequest: false,
    validate: true,
    completion: true,
    hover: true,
    format: {enable: true},
});
export default function YamlEditor({
    value,
    onChange,
    height = 580,
    readOnly = false,
}: {
    value: string;
    onChange?: (value: string) => void;
    height?: number;
    readOnly?: boolean;
}) {
    const {scheme} = useColorScheme();
    return (
        <Editor
            height={height}
            language="yaml"
            value={value}
            theme={scheme === 'dark' ? 'vs-dark' : 'light'}
            onChange={(value) => {
                onChange?.(value ?? '');
            }}
            options={{
                readOnly,
                minimap: {enabled: false},
                fontSize: 13,
                lineHeight: 22,
                padding: {top: 16},
                scrollBeyondLastLine: false,
                automaticLayout: true,
                tabSize: 2,
                wordWrap: 'on',
            }}
        />
    );
}

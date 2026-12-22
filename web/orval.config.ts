import {defineConfig} from 'orval';

export default defineConfig({
    panel: {
        input: process.env.PANEL_OPENAPI_INPUT ?? '../docs/api/panel.openapi.json',
        output: {
            target: process.env.PANEL_CLIENT_OUTPUT ?? './src/api/generated/panel.ts',
            client: 'fetch',
            schemas: {path: process.env.PANEL_MODELS_OUTPUT ?? './src/api/generated/models', type: 'zod'},
            clean: true,
            override: {
                mutator: {path: './src/api/transport.ts', name: 'panelFetch'},
                includeZodSchemaInArguments: true,
                fetch: {includeHttpResponseReturnType: false, runtimeValidation: true},
            },
        },
    },
});

import {useState} from 'react';
import {generateForm} from '@rjsf/antd';
import validator, {customizeValidator} from '@rjsf/validator-ajv8';
import Ajv2020 from 'ajv/dist/2020';
import type {RJSFSchema} from '@rjsf/utils';
import {z} from 'zod';
import {Button} from '../ui';

const Form = generateForm<Record<string, unknown>, RJSFSchema, Record<string, unknown>>();
const validator2020 = customizeValidator({AjvClass: Ajv2020});
const ObjectInput = z.record(z.string(), z.json());
export function SchemaForm({
    schema,
    initialData,
    onSubmit,
    loading,
    submitLabel = 'Сохранить',
}: {
    schema: RJSFSchema;
    initialData?: Record<string, unknown>;
    onSubmit: (value: z.infer<typeof ObjectInput>) => void;
    loading?: boolean;
    submitLabel?: string;
}) {
    const [formData, setFormData] = useState<Record<string, unknown>>(initialData ?? {});
    return (
        <Form
            schema={schema}
            formData={formData}
            onChange={event => {setFormData(event.formData ?? {});}}
            validator={schema.$schema?.includes('2020-12') ? validator2020 : validator}
            onSubmit={(event) => {
                onSubmit(ObjectInput.parse(event.formData));
            }}
            showErrorList="top"
            liveValidate={false}
        >
            <Button type="primary" htmlType="submit" loading={loading}>
                {submitLabel}
            </Button>
        </Form>
    );
}

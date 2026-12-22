import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
    DatasetNameSchema,
    LongMemEvalDatasetSchema,
    QuestionTypeSchema,
    type DatasetName,
    type LongMemEvalQuestion,
    type QuestionType,
} from './contracts';
import {DATA_ROOT} from './paths';

const DATASET_FILES: Record<DatasetName, string> = {
    oracle: 'longmemeval_oracle.json',
    s: 'longmemeval_s_cleaned.json',
};

const DATASET_URLS: Record<DatasetName, string> = {
    oracle: 'https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_oracle.json',
    s: 'https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_s_cleaned.json',
};

export function datasetPath(name: DatasetName): string {
    const root = process.env.LONGMEMEVAL_DATA_ROOT === undefined
        ? DATA_ROOT
        : path.resolve(process.env.LONGMEMEVAL_DATA_ROOT);
    return path.join(root, DATASET_FILES[name]);
}

export function datasetUrl(name: DatasetName): string {
    return DATASET_URLS[name];
}

export function loadDataset(name: DatasetName): {
    questions: LongMemEvalQuestion[];
    path: string;
    sha256: string;
} {
    const parsedName = DatasetNameSchema.parse(name);
    const file = datasetPath(parsedName);
    if (!fs.existsSync(file)) {
        throw new Error(`Dataset is missing: ${file}. Run npm run setup -- --dataset ${name}`);
    }
    const source = fs.readFileSync(file);
    const questions = LongMemEvalDatasetSchema.parse(JSON.parse(source.toString('utf8')) as unknown);
    return {
        questions,
        path: file,
        sha256: createHash('sha256').update(source).digest('hex'),
    };
}

export type SelectionOptions = {
    limit: number;
    offset: number;
    questionTypes: QuestionType[];
    perType: number | null;
};

export type QuestionStratum = QuestionType | 'abstention';

const QUESTION_STRATA: readonly QuestionStratum[] = [
    'single-session-user',
    'single-session-assistant',
    'single-session-preference',
    'temporal-reasoning',
    'knowledge-update',
    'multi-session',
    'abstention',
];

export function selectQuestions(
    questions: readonly LongMemEvalQuestion[],
    options: SelectionOptions,
): LongMemEvalQuestion[] {
    const allowed = new Set(options.questionTypes.map((type) => QuestionTypeSchema.parse(type)));
    const filtered = allowed.size === 0
        ? [...questions]
        : questions.filter((question) => allowed.has(question.question_type));
    if (options.perType === null) {
        return interleaveStrata(filtered).slice(options.offset, options.offset + options.limit);
    }
    if (options.offset !== 0) {
        throw new Error('--offset cannot be combined with --per-type');
    }
    const counts = new Map<QuestionStratum, number>();
    const selected: LongMemEvalQuestion[] = [];
    for (const question of interleaveStrata(filtered)) {
        const stratum = questionStratum(question);
        const count = counts.get(stratum) ?? 0;
        if (count >= options.perType) continue;
        counts.set(stratum, count + 1);
        selected.push(question);
    }
    return selected;
}

export function questionStratum(
    question: Pick<LongMemEvalQuestion, 'question_id' | 'question_type'>,
): QuestionStratum {
    return question.question_id.includes('_abs') ? 'abstention' : question.question_type;
}

function interleaveStrata(
    questions: readonly LongMemEvalQuestion[],
): LongMemEvalQuestion[] {
    const byStratum = new Map<QuestionStratum, LongMemEvalQuestion[]>(
        QUESTION_STRATA.map((stratum) => [stratum, []]),
    );
    for (const question of questions) byStratum.get(questionStratum(question))?.push(question);
    for (const bucket of byStratum.values()) {
        bucket.sort((left, right) => selectionRank(left).localeCompare(selectionRank(right)));
    }
    const interleaved: LongMemEvalQuestion[] = [];
    for (let index = 0; interleaved.length < questions.length; index += 1) {
        let appended = false;
        for (const stratum of QUESTION_STRATA) {
            const question = byStratum.get(stratum)?.[index];
            if (question === undefined) continue;
            interleaved.push(question);
            appended = true;
        }
        if (!appended) break;
    }
    return interleaved;
}

function selectionRank(question: Pick<LongMemEvalQuestion, 'question_id'>): string {
    return createHash('sha256')
        .update(`sprout-longmemeval-selection-v1\u0000${question.question_id}`)
        .digest('hex');
}

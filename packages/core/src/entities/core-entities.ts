import {defineEntity, defineRelation, MEMORY_EMBEDDING_DIMENSIONS, MEMORY_EMBEDDING_FIELD, z} from '@sprout/sdk/package';
import type {SproutEntity, SproutRelation} from '@sprout/sdk/package';
import {
    TASK_CONTRACT_ID,
    TASK_PROFILE_CONTRACT_ID,
} from '../domain/classification-contract-catalog';
import {DEVELOPMENT_ENTITIES, DEVELOPMENT_RELATIONS} from './development-entities';
import {KNOWLEDGE_ENTITIES} from './knowledge-entities';
import {KNOWLEDGE_RELATIONS} from './knowledge-relations';
import {MemoryKeySchema} from './memory-key';
import {MEMORY_PROJECTION_ENTITIES} from './memory-projections';

export const NOTE_ENTITY_ID = 'sprout://entities/note';
export const PERSON_ENTITY_ID = 'sprout://entities/person';
export const PROJECT_ENTITY_ID = 'sprout://entities/project';
export const TASK_ENTITY_ID = 'sprout://entities/task';
export const TASK_PROFILE_ENTITY_ID = 'sprout://entities/task-profile';

export const RELATES_TO_RELATION_ID = 'sprout://relations/relates-to';
export const NOTE_ABOUT_RELATION_ID = 'sprout://relations/note-about';
export const TASK_PROFILE_OF_RELATION_ID = 'sprout://relations/task-profile-of';
export const WORKS_ON_RELATION_ID = 'sprout://relations/works-on';
export const RESPONSIBLE_FOR_RELATION_ID = 'sprout://relations/responsible-for';

export const PROJECT_STATUSES = ['active', 'paused', 'done', 'archived'] as const;

export const NOTE_CATEGORIES = [
    'fact',
    'decision',
    'preference',
    'convention',
    'incident',
] as const;

/**
 * Free-form long-term memory entry. Everything an agent learns that has no
 * dedicated contract lands here, so memory is useful before any typed entity
 * exists for a domain.
 */
export const NoteSchema = z.object({
    title: z.string().trim().min(1).max(200)
        .describe('Short headline that identifies the note in search results.'),
    body: z.string().trim().min(1).max(20_000)
        .describe('Full note text: the fact, decision, or observation being remembered.'),
    category: z.enum(NOTE_CATEGORIES)
        .describe('What kind of knowledge this note holds.'),
    tags: z.array(z.string().trim().min(1).max(64)).max(32).default([])
        .describe('Short labels used to group related notes.'),
}).strict();

export type Note = z.infer<typeof NoteSchema>;

/**
 * A person the assistant knows about: a colleague, a stakeholder, or an external
 * contact. Details belong in linked notes; this is the orientation record.
 */
export const PersonSchema = z.object({
    key: MemoryKeySchema
        .describe('Stable slug for this person, usually derived from their full name.'),
    fullName: z.string().trim().min(1).max(200)
        .describe('The name this person is normally called by.'),
    aliases: z.array(z.string().trim().min(1).max(120)).max(16).default([])
        .describe('Other names, nicknames, and chat handles, so a search finds them either way.'),
    role: z.string().trim().min(1).max(200).optional()
        .describe('What they do, as a free-form title rather than a fixed vocabulary.'),
    email: z.string().trim().min(1).max(320).optional()
        .describe('Work email address, when known.'),
    timezone: z.string().trim().min(1).max(64).optional()
        .describe('IANA timezone name, used to reason about their working hours.'),
    summary: z.string().trim().min(1).max(4_000)
        .describe('One paragraph of orientation: what to know before working with them.'),
    tags: z.array(z.string().trim().min(1).max(64)).max(32).default([])
        .describe('Short labels used to group people.'),
}).strict();

export type Person = z.infer<typeof PersonSchema>;

/**
 * A body of work the team refers to by name. Deliberately not the detected
 * build/toolchain profile: this is what people mean in conversation.
 */
export const ProjectSchema = z.object({
    key: MemoryKeySchema
        .describe('Stable slug for this project, usually derived from its name.'),
    name: z.string().trim().min(1).max(200)
        .describe('The name the team uses for this project.'),
    summary: z.string().trim().min(1).max(8_000)
        .describe('What the project is and why it exists, in a paragraph or two.'),
    status: z.enum(PROJECT_STATUSES)
        .describe('Where the project currently stands.'),
    repositories: z.array(z.string().trim().min(1).max(512)).max(32).default([])
        .describe('Repository paths or URLs that hold the project code.'),
    links: z.array(z.string().trim().min(1).max(2_000)).max(32).default([])
        .describe('Tracker boards, documents, and dashboards worth opening for this project.'),
    tags: z.array(z.string().trim().min(1).max(64)).max(32).default([])
        .describe('Short labels used to group projects.'),
}).strict();

export type Project = z.infer<typeof ProjectSchema>;

/**
 * `embeddings` declares the vector slot the memory feature fills from the
 * entity's own `searchable` prose. Only kinds whose records are identified by
 * prose carry one: `TaskProfile` is a classification tuple with no free text,
 * so a vector for it would encode nothing a lexical match does not already.
 *
 * The slot is materialized on the graph node, never on the payload schema
 * above, so an agent cannot supply a vector; the memory feature computes it,
 * together with a digest of the text it was computed from.
 */
export const CORE_ENTITIES: readonly SproutEntity[] = Object.freeze([
    defineEntity({
        id: NOTE_ENTITY_ID,
        name: 'Note',
        memoryGuidance: {
            write: ['Use only when a more specific entity does not fit. Resolve the concrete subject; preserve attribution of assistant explanations.'],
            recall: ['Read the complete note and its sources; an attributed explanation is not verified truth.'],
            update: ['Correct the exact subject and attribute; do not replace another topic or author.'],
        },
        description:
            'A free-form remembered fact, decision, preference, convention, or incident.',
        schema: NoteSchema,
        searchable: ['title', 'body'],
        preview: {title: {kind: 'claim'}, summaryField: 'body'},
        claim: {},
        embeddings: [{field: MEMORY_EMBEDDING_FIELD, dimensions: MEMORY_EMBEDDING_DIMENSIONS}],
    }),
    defineEntity({
        id: TASK_ENTITY_ID,
        name: 'Task',
        memoryGuidance: {
            write: [
                'Copy the exact provider-neutral task identity and link its repository or project when known.',
                'Related status claims use this exact known Task node as subject, or candidateRef to a supported Task created in the same batch. The reporting observer belongs in evidenceRefs, not in the claim subject. Never invent an entity ID, object reference or Fact node to represent a task.',
            ],
            recall: ['Treat status as a dated observation; the issuing tracker remains authoritative.'],
            update: ['Keep the task key stable and refresh mutable fields only from a newer source.'],
        },
        contextSubject: {fields: ['key', 'title']},
        description:
            'A provider-neutral task as defined by the core task contract, remembered for later recall.',
        contractId: TASK_CONTRACT_ID,
        searchable: ['title', 'description'],
        preview: {title: {kind: 'field', field: 'title'}, summaryField: 'description'},
        embeddings: [{field: MEMORY_EMBEDDING_FIELD, dimensions: MEMORY_EMBEDDING_DIMENSIONS}],
        identity: ['key'],
    }),
    defineEntity({
        id: PERSON_ENTITY_ID,
        name: 'Person',
        memoryGuidance: {
            write: ['Reuse exact identity; never merge people from similar names. Link personal claims to this person.'],
            recall: ['Resolve the requested person before reading personal facts or preferences.'],
            update: ['Preserve identity and provenance; use explicit identity evidence for account links.'],
        },
        contextSubject: {fields: ['fullName', 'aliases']},
        description: 'A colleague, stakeholder, or external contact worth remembering.',
        schema: PersonSchema,
        searchable: ['fullName', 'summary'],
        preview: {title: {kind: 'field', field: 'fullName'}, summaryField: 'summary'},
        embeddings: [{field: MEMORY_EMBEDDING_FIELD, dimensions: MEMORY_EMBEDDING_DIMENSIONS}],
        identity: ['key'],
    }),
    defineEntity({
        id: PROJECT_ENTITY_ID,
        name: 'Project',
        memoryGuidance: {
            write: ['Represent a named body of work, distinct from its services and repositories; link related objects using declared relations.'],
            recall: ['Use the exact project as context; a neighbouring project does not inherit its rules.'],
            update: ['Keep the project key stable; cite new evidence when its purpose or status changes.'],
        },
        contextSubject: {fields: ['name', 'key', 'repositories'], labels: ['project', 'проект', 'проекта', 'проекте']},
        description: 'A named body of work the team refers to in conversation.',
        schema: ProjectSchema,
        searchable: ['name', 'summary'],
        preview: {title: {kind: 'field', field: 'name'}, summaryField: 'summary'},
        embeddings: [{field: MEMORY_EMBEDDING_FIELD, dimensions: MEMORY_EMBEDDING_DIMENSIONS}],
        identity: ['key'],
    }),
    defineEntity({
        id: TASK_PROFILE_ENTITY_ID,
        name: 'TaskProfile',
        memoryGuidance: {
            write: ['Store only an observed classification tied to the exact task, not a new source of requirements.'],
            recall: ['Use the profile as orientation and read the authoritative task for requirements.'],
            update: ['Refresh classification only for the same task and retain its supporting observation.'],
        },
        description:
            'The classification profile produced for a task: kind, scope, criticality and confidence.',
        contractId: TASK_PROFILE_CONTRACT_ID,
        identity: ['taskKey'],
    }),
    ...MEMORY_PROJECTION_ENTITIES,
    ...KNOWLEDGE_ENTITIES,
    ...DEVELOPMENT_ENTITIES,
]);

export const CORE_RELATIONS: readonly SproutRelation[] = Object.freeze([
    defineRelation({
        id: RELATES_TO_RELATION_ID,
        name: 'relatesTo',
        description: 'Untyped association between any two remembered entries.',
        from: [],
        to: [],
        schema: z.object({
            reason: z.string().trim().min(1).max(2_000).optional()
                .describe('Why the two entries are associated.'),
        }).strict(),
    }),
    defineRelation({
        id: NOTE_ABOUT_RELATION_ID,
        name: 'noteAbout',
        description: 'Connects a note to the subject it describes.',
        from: ['Note'],
        to: ['Task', 'Person', 'Project'],
        expansion: {direction: 'out', transit: false, priority: 20},
    }),
    defineRelation({
        id: WORKS_ON_RELATION_ID,
        name: 'worksOn',
        description: 'Connects a person to a project they work on.',
        from: ['Person'],
        to: ['Project'],
        schema: z.object({
            role: z.string().trim().min(1).max(200).optional()
                .describe('What this person does on this project.'),
            since: z.string().trim().min(1).max(64).optional()
                .describe('When they started, as a date or a plain description.'),
        }).strict(),
        expansion: {direction: 'both', transit: false, priority: 20},
    }),
    defineRelation({
        id: RESPONSIBLE_FOR_RELATION_ID,
        name: 'responsibleFor',
        description: 'Connects a person to a task they are responsible for.',
        from: ['Person'],
        to: ['Task'],
        expansion: {direction: 'both', transit: false, priority: 20},
    }),
    defineRelation({
        id: TASK_PROFILE_OF_RELATION_ID,
        name: 'taskProfileOf',
        description: 'Connects a classification profile to the task it profiles.',
        from: ['TaskProfile'],
        to: ['Task'],
        cardinality: 'unique',
        expansion: {direction: 'both', transit: false, priority: 50},
    }),
    ...KNOWLEDGE_RELATIONS,
    ...DEVELOPMENT_RELATIONS,
]);

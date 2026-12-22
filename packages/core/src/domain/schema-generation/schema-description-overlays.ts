const CLASSIFICATION_PROPERTY_DESCRIPTIONS = Object.freeze({
    abi: 'Normalized ABI identifier when applicable.',
    acceptanceCriteria: 'Stable-sorted acceptance criteria with identifiers removed.',
    actionId: 'Exact persisted action identifier.',
    actionType: 'Registered literal action type.',
    aggregation: 'Aggregation applied to the metric window.',
    algorithm: 'Cryptographic digest algorithm applied to the canonical bytes.',
    allowedEndpointClasses: 'Registered network endpoint classes admitted for execution.',
    architecture: 'Normalized target architecture identifier.',
    artifactKind: 'Core kind of artifact to create or change.',
    artifactKinds: 'Stable-sorted closed artifact categories.',
    artifactMediaTypes: 'MIME types the project can produce as artifacts.',
    artifacts: 'Immutable artifacts already associated with the task.',
    base: 'Exact immutable base revision.',
    baseRevision: 'Optional diff base selector.',
    blob: 'Content-addressed blob carrying the artifact bytes.',
    blobId: 'Engine-issued immutable blob identifier.',
    blocking: 'Whether the represented question or contradiction blocks downstream readiness.',
    buildTargets: 'Detected build and test targets.',
    canonicalization: 'Canonical byte representation used before hashing.',
    capabilities: 'Registered stable capabilities exposed by the toolchain.',
    capabilityId: 'Registered executable navigation capability.',
    capabilitySetHash: 'Canonical revision-independent executable capability identity.',
    charset: 'Required text encoding.',
    choiceLabels: 'Original ordered choice labels, either empty or two through twenty.',
    choices: 'Ordered choices for a choice-based question, otherwise empty.',
    collectedAt: 'RFC 3339 observation time for this context revision.',
    collectionPolicy: 'Exact registered policy that determined required sources and resolvers.',
    commitSha: 'Immutable full commit identifier.',
    complete: 'Whether every required source and resolver completed successfully.',
    confidence: 'Confidence in the classification itself.',
    constraints: 'Explicit task or execution constraints that must be preserved.',
    content: 'Bounded immutable UTF-8 text content.',
    contentHash: 'Optional digest of the exact referenced content.',
    context: 'Prepared context or bounded explanation associated with the current object.',
    contradictions: 'Explicit conflicts between collected evidence.',
    coverage: 'Derived completeness and omission accounting.',
    createdAt: 'RFC 3339 timestamp when the immutable object was created.',
    criticality: 'Closed consequence level if the task is handled incorrectly.',
    decision: 'Recorded product or operational choice.',
    decisions: 'Stable-sorted product decisions without evidence locators.',
    dependencies: 'Directed relationships to other stable task keys.',
    dependencyRelations: 'Stable-sorted relation kinds with dependent task keys removed.',
    description: 'Bounded semantic description treated as data by its consumer.',
    detectedAt: 'RFC 3339 timestamp when the profile was detected.',
    digest: 'Lowercase SHA-256 content identity with its algorithm prefix.',
    discoveredSourceIds: 'Source reports discovered through this resolver.',
    domain: 'Selected closed core audit domain.',
    effectiveSchemaId: 'Digest-qualified identity of the contract used for normalization.',
    end: 'Inclusive one-based ending line, not earlier than start.',
    endianness: 'Target byte-order behavior.',
    environment: 'Bounded environment identity when one is selected.',
    eventId: 'Exact persisted runtime event identifier.',
    evidenceCatalog: 'Dense zero-based catalog of classifier-compatible evidence summaries.',
    evidenceIds: 'Exact evidence identifiers referenced by the current object.',
    evidenceIndex: 'Dense zero-based index used only inside this model call.',
    evidenceIndices: 'Selected dense indices from the supplied evidence catalog.',
    evidences: 'Exact immutable evidence values supporting the current object.',
    existingArtifactId: 'Existing artifact identity, or null for a new artifact.',
    expectedVersion: 'Authoritative immutable version observed during hydration.',
    facts: 'Evidence-backed factual statements discovered from the sources.',
    hardwareCapabilityIds: 'Registered target hardware capabilities.',
    id: 'Engine-issued immutable identifier for the current contract object.',
    ids: 'Engine-issued unique UUIDs in request order.',
    key: 'Stable namespaced business key of the task.',
    kind: 'Closed discriminator or semantic category selected for the current object.',
    label: 'Human-facing choice label.',
    labels: 'Bounded redacted metric labels.',
    languageFamilies: 'Bounded normalized language-family routing signals.',
    languages: 'Normalized detected languages and tool dialects.',
    licenseRequirementIds: 'Registered entitlement requirements.',
    limitation: 'Bounded reason for any non-completed or truncated outcome.',
    lineageId: 'Stable engine-issued context refresh lineage.',
    lineRange: 'Optional exact line range within the file.',
    maxSelections: 'Maximum selected choices for choice modes, otherwise null.',
    mediaType: 'MIME type of the represented bytes.',
    metricName: 'Registered bounded metric name.',
    minSelections: 'Minimum selected choices for choice modes, otherwise null.',
    missingRequiredResolverCount: 'Number of required resolvers without a completed outcome.',
    missingRequiredSourceCount: 'Number of required sources not fully collected.',
    missingResolverIds: 'Required resolver attempts without a completed outcome.',
    missingSourceIds: 'Required sources that were missing, denied, stale, or truncated.',
    mode: 'Closed execution, navigation, or interaction mode.',
    mutationRepository: 'Sole repository mutation boundary, or null for a non-repository task.',
    network: 'Effective project network requirement.',
    normalization: 'Whether an exact contract normalized the source before hashing.',
    observedAt: 'RFC 3339 timestamp when the source was observed.',
    offlineRequired: 'Whether build and test must be reproducible offline.',
    openQuestions: 'Stable-sorted unresolved questions without identities or principals.',
    operatingSystem: 'Normalized operating system or runtime identifier.',
    optionalOmittedSourceCount: 'Number of optional sources explicitly omitted.',
    optionalOmittedSourceIds: 'Optional sources that were not fully collected.',
    origin: 'Reason the source entered the bounded collection.',
    path: 'Repository-relative file or target path.',
    payload: 'Immutable inline text or content-addressed blob payload.',
    primaryTarget: 'Exact snapshot of the original Task target.',
    principal: 'Exact human principal associated with the evidence.',
    profile: 'Evidence-backed semantic profile selected from the supplied task and context.',
    profileHash: 'Canonical identity of the full exact-revision profile.',
    projectKind: 'Closed standard project category.',
    projectProfiles: 'Exact execution profile for each collected repository revision.',
    proseLimitations: 'Presentation-only limitations that do not grant capabilities.',
    provenanceEvidenceIds: 'Exact evidence identifiers establishing the uncertainty.',
    rationale: 'Brief explanation of the selected semantic profile.',
    receivedAt: 'RFC 3339 response receipt timestamp.',
    recommended: 'Whether this is the sole recommended choice.',
    reference: 'Strict identity of the attempted source.',
    referenceKinds: 'Stable-sorted closed reference discriminators without locators.',
    references: 'Strict typed resources relevant to the task.',
    refreshReason: 'Reason this context lineage revision was created.',
    relation: 'Direction of the relationship relative to this task.',
    repository: 'Stable repository identity associated with the current object.',
    repositoryScopes: 'Repositories to which the fact applies.',
    requestedRole: 'Optional closed role requested when no principal is named.',
    required: 'Whether the collection policy requires the current route or source.',
    requiredCapabilityIds: 'Runtime or module capabilities required by the project.',
    requiredResourceIds: 'Runner or hardware resource classes required by the project.',
    requiredSourceIds: 'All source reports marked as required.',
    requirements: 'Stable-sorted requirement text.',
    requiresHardware: 'Whether valid execution requires physical or shared hardware.',
    resolutionEvidenceIds: 'Evidence identifiers supporting the exact resolution.',
    resolutionSnapshotHash: 'Canonical identity of selector resolution inputs and outputs.',
    resolvedBaseRevision: 'Immutable resolution of the base selector, otherwise null.',
    resolvedTargetRevision: 'Immutable resolution of the target selector, otherwise null.',
    resolvers: 'Complete bounded set of attempted context resolvers.',
    responseId: 'Exact persisted response identifier.',
    resultPath: 'Restricted JSON Pointer into the validated persisted result.',
    revision: 'Exact immutable repository or lineage revision.',
    role: 'Semantic role of the source in the context.',
    rootPaths: 'Repository-relative POSIX workspace roots.',
    runId: 'Exact persisted workflow run.',
    sampledAt: 'RFC 3339 sample timestamp.',
    scope: 'Closed breadth of affected domain.',
    selectionMode: 'Wire shape expected from a final answer.',
    selector: 'Branch, tag, label, or provider expression to resolve.',
    semanticNavigation: 'Available semantic and text navigation routes.',
    serviceKey: 'Namespaced stable service identity.',
    sizeBytes: 'Exact positive size of the stored blob.',
    snapshotHash: 'Canonical semantic identity of the normalized context.',
    source: 'Exact typed resource or persisted execution supporting the claim.',
    sourceKind: 'Closed evidence source discriminator without its resource locator.',
    sourceReference: 'Stable provider-scoped identity of the mutable task source.',
    sourceRunId: 'Workflow run that produced the artifact.',
    sources: 'Unique explicit source collection reports.',
    sourceSnapshotHash: 'Canonical provider projection used to build the Task.',
    start: 'Inclusive one-based starting line.',
    statement: 'Bounded factual statement without recommendation.',
    status: 'Exhaustive persisted outcome for the current operation.',
    storageId: 'Stable Sprout storage identifier for the repository.',
    stream: 'Bounded runtime log stream category.',
    summary: 'Bounded redacted statement established by the source.',
    supersedesSnapshotHash: 'Exact previous context snapshot hash, or null for revision one.',
    symbol: 'Optional qualified symbol name within the file.',
    target: 'Single typed task target, or null before target discovery.',
    targetPlatforms: 'Detected target runtime or hardware platforms.',
    targetPrincipals: 'Exact preferred recipients in routing order.',
    targetRevision: 'Desired exact or symbolic target revision selector.',
    targetType: 'Closed core target discriminator without a resource locator.',
    task: 'Complete Task whose semantic profile is requested.',
    taskKey: 'Exact stable key of the represented Task.',
    taskSnapshotHash: 'Canonical identity of the complete input Task.',
    taskSourceGuard: 'Mutable external task concurrency guard when required.',
    testLevels: 'Closed test levels supported by the project.',
    text: 'Exact question or statement text.',
    title: 'Bounded human-facing title.',
    toolchainId: 'Exact backing toolchain when the route has one.',
    toolchainIds: 'Toolchains required to build or validate this target.',
    toolchains: 'Exact detected build, test, and navigation toolchains.',
    toolName: 'Registered literal tool name.',
    type: 'Closed target discriminator.',
    unit: 'Registered bounded metric unit.',
    url: 'Credential-free absolute HTTPS resource URL.',
    userId: 'Stable identity-service user identifier.',
    value: 'Exact scalar or contract value represented by the field.',
    valueType: 'JSON type of the source value before canonicalization.',
    verification: 'Explicit verification method when supplied.',
    version: 'Exact semantic version of the represented policy or component.',
    waitRequestId: 'Wait request that accepted the response.',
    windowEnd: 'RFC 3339 window end, or null for an instant sample.',
    windowStart: 'RFC 3339 window start, or null for an instant sample.',
    wordSizeBits: 'Positive machine word size when applicable.',
    workflowName: 'Literal catalog workflow name for the run.',
    workingBranch: 'Writable branch name required only by mutating consumers.',
    workspace: 'Exact build and source topology of the repository.',
} satisfies Readonly<Record<string, string>>);

const CLASSIFICATION_CONTRACT_METADATA = Object.freeze({
    'sprout://contracts/analysis-taxonomy': {
        title: 'Analysis taxonomy',
        description: 'Closed audit-domain, confidence, and risk classifications.',
    },
    'sprout://contracts/artifact': {
        title: 'Artifact',
        description: 'Immutable workflow artifact with inline or content-addressed payload.',
    },
    'sprout://contracts/blob-ref': {
        title: 'Blob reference',
        description: 'Content-addressed reference to immutable bytes managed by Sprout.',
    },
    'sprout://contracts/classify-task-input': {
        title: 'Classify task input',
        description: 'A complete Task with the bounded prepared context to classify it against.',
    },
    'sprout://contracts/classify-task-output': {
        title: 'Classify task output',
        description: 'Evidence-backed semantic profile returned for a Task.',
    },
    'sprout://contracts/evidence': {
        title: 'Evidence',
        description: 'Immutable evidence observation with a strict typed source.',
    },
    'sprout://contracts/identifier': {
        title: 'Identifier',
        description: 'Canonical UUID or stable namespaced task key.',
    },
    'sprout://contracts/prepared-task-context': {
        title: 'Prepared task context',
        description: 'Bounded, evidence-backed context snapshot prepared for one Task version.',
    },
    'sprout://contracts/principal-ref': {
        title: 'Principal reference',
        description: 'Stable reference to a Sprout user principal.',
    },
    'sprout://contracts/project-execution-profile': {
        title: 'Project execution profile',
        description: 'Evidence-backed execution capabilities for one immutable repository revision.',
    },
    'sprout://contracts/question': {
        title: 'Question',
        description: 'Strict question wire contract with explicit answer selection semantics.',
    },
    'sprout://contracts/repository-ref': {
        title: 'Repository reference',
        description: 'Stable reference to a repository registered as Sprout storage.',
    },
    'sprout://contracts/repository-target': {
        title: 'Repository target',
        description: 'Repository task target with immutable resolution evidence.',
    },
    'sprout://contracts/revision-ref': {
        title: 'Revision reference',
        description: 'Exact immutable Git revision in a registered repository.',
    },
    'sprout://contracts/target': {
        title: 'Target',
        description: 'Strict repository, artifact, or service target for a Task.',
    },
    'sprout://contracts/task': {
        title: 'Task',
        description: 'Complete immutable semantic Task accepted by workflow classification.',
    },
    'sprout://contracts/task-classification-draft': {
        title: 'Task classification draft',
        description: 'Identifier-free model classification constrained to the core taxonomy.',
    },
    'sprout://contracts/task-classification-context': {
        title: 'Task classification context',
        description: 'Bounded coverage, facts, contradictions and evidence catalog for classification.',
    },
    'sprout://contracts/task-classification-model-input': {
        title: 'Task classification model input',
        description: 'The Task and bounded context envelope supplied to the classifier model.',
    },
    'sprout://contracts/task-profile': {
        title: 'Task profile',
        description: 'Evidence-backed semantic classification of one stable Task key.',
    },
    'sprout://contracts/task-reference': {
        title: 'Task reference',
        description: 'Strict typed reference to a repository, task, workflow result, or HTTPS URL.',
    },
    'sprout://contracts/task-source-version-guard': {
        title: 'Task source version guard',
        description: 'Immutable concurrency guard for a mutable external Task source.',
    },
    'sprout://contracts/workflow-value-tools': {
        title: 'Workflow value tools',
        description: 'JSON values and deterministic UUID and hash workflow utility inputs.',
    },
} satisfies Readonly<Record<string, {
    readonly title: string;
    readonly description: string;
}>>);

type ClassificationPropertyDescriptionKey = keyof typeof CLASSIFICATION_PROPERTY_DESCRIPTIONS;
type ClassificationContractId = keyof typeof CLASSIFICATION_CONTRACT_METADATA;

const UNIQUE_ARRAY_PROPERTY_NAMES = new Set([
    'allowedEndpointClasses',
    'artifactMediaTypes',
    'capabilities',
    'dependencies',
    'discoveredSourceIds',
    'evidenceIds',
    'evidenceIndices',
    'hardwareCapabilityIds',
    'ids',
    'languageFamilies',
    'languages',
    'licenseRequirementIds',
    'missingResolverIds',
    'missingSourceIds',
    'optionalOmittedSourceIds',
    'provenanceEvidenceIds',
    'repositoryScopes',
    'requiredCapabilityIds',
    'requiredResourceIds',
    'requiredSourceIds',
    'resolutionEvidenceIds',
    'rootPaths',
    'targetPrincipals',
    'testLevels',
    'toolchainIds',
]);

const REPOSITORY_PATH_PATTERN =
    '^(?:[^/\\\\]*[^./\\\\][^/\\\\]*|\\.{3,})(?:/(?:[^/\\\\]*[^./\\\\][^/\\\\]*|\\.{3,}))*$';
const VALID_UNICODE_PATTERN =
    '^(?:[^\\uD800-\\uDFFF]|[\\uD800-\\uDBFF][\\uDC00-\\uDFFF])*$';

export function classificationOverlayContractIds(): readonly string[] {
    return Object.freeze(Object.keys(CLASSIFICATION_CONTRACT_METADATA));
}

export function applyClassificationSchemaDescriptionOverlay(
    schema: Readonly<Record<string, unknown>>,
    contractId: string,
): Readonly<Record<string, unknown>> {
    const copy = cloneJsonObject(schema);
    const metadata = classificationContractMetadata(contractId);
    copy.title = metadata.title;
    copy.description = metadata.description;
    applyContractStructuralConstraints(copy, contractId);
    applyStructuralConstraints(copy);
    applyDescriptions(copy);
    return copy;
}

export function applyReusableClassificationSchemaOverlay(
    schema: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
    const copy = cloneJsonObject(schema);
    applyStructuralConstraints(copy);
    applyKnownDescriptions(copy);
    return copy;
}

function applyDescriptions(value: unknown): void {
    if (Array.isArray(value)) {
        value.forEach(applyDescriptions);
        return;
    }
    if (!isRecord(value)) return;
    const properties = value.properties;
    if (isRecord(properties)) {
        for (const [propertyName, propertySchema] of Object.entries(properties)) {
            if (!isRecord(propertySchema)) {
                throw new TypeError(
                    `Classification JSON Schema property "${propertyName}" is not an object schema.`,
                );
            }
            if (
                typeof propertySchema.description !== 'string'
                || propertySchema.description.trim().length === 0
            ) {
                const description = classificationPropertyDescription(propertyName);
                if (description === undefined) {
                    throw new TypeError(
                        `Classification JSON Schema property "${propertyName}" lacks a description overlay.`,
                    );
                }
                propertySchema.description = description;
            }
            applyDescriptions(propertySchema);
        }
    }
    for (const [key, nested] of Object.entries(value)) {
        if (key !== 'properties') applyDescriptions(nested);
    }
}

function applyKnownDescriptions(value: unknown): void {
    if (Array.isArray(value)) {
        value.forEach(applyKnownDescriptions);
        return;
    }
    if (!isRecord(value)) return;
    const properties = value.properties;
    if (isRecord(properties)) {
        for (const [propertyName, propertySchema] of Object.entries(properties)) {
            if (!isRecord(propertySchema)) continue;
            if (
                typeof propertySchema.description !== 'string'
                || propertySchema.description.trim().length === 0
            ) {
                const description = classificationPropertyDescription(propertyName);
                if (description !== undefined) propertySchema.description = description;
            }
            applyKnownDescriptions(propertySchema);
        }
    }
    for (const [key, nested] of Object.entries(value)) {
        if (key !== 'properties') applyKnownDescriptions(nested);
    }
}

function classificationPropertyDescription(propertyName: string): string | undefined {
    if (!Object.prototype.hasOwnProperty.call(CLASSIFICATION_PROPERTY_DESCRIPTIONS, propertyName)) {
        return undefined;
    }
    return CLASSIFICATION_PROPERTY_DESCRIPTIONS[
        propertyName as ClassificationPropertyDescriptionKey
    ];
}

function classificationContractMetadata(
    contractId: string,
): {readonly title: string; readonly description: string} {
    if (!Object.prototype.hasOwnProperty.call(CLASSIFICATION_CONTRACT_METADATA, contractId)) {
        throw new TypeError(`Classification contract "${contractId}" lacks root metadata.`);
    }
    return CLASSIFICATION_CONTRACT_METADATA[contractId as ClassificationContractId];
}

function applyContractStructuralConstraints(
    schema: Record<string, unknown>,
    contractId: string,
): void {
    if (contractId !== 'sprout://contracts/workflow-value-tools') return;
    const definitions = requireRecord(schema.$defs, 'workflow-value-tools $defs');
    const jsonValue = requireRecord(definitions.__schema0, 'workflow-value-tools JsonValue');
    const variants = requireArray(jsonValue.anyOf, 'workflow-value-tools JsonValue anyOf');
    const stringVariant = variants.find((variant) =>
        isRecord(variant) && variant.type === 'string'
    );
    if (!isRecord(stringVariant)) {
        throw new TypeError('workflow-value-tools lacks the recursive string variant.');
    }
    stringVariant.pattern = VALID_UNICODE_PATTERN;
    const objectVariant = variants.find((variant) =>
        isRecord(variant) && variant.type === 'object'
    );
    if (!isRecord(objectVariant)) {
        throw new TypeError('workflow-value-tools lacks the recursive object variant.');
    }
    const propertyNames = requireRecord(
        objectVariant.propertyNames,
        'workflow-value-tools JsonValue propertyNames',
    );
    propertyNames.pattern = VALID_UNICODE_PATTERN;
}

function applyStructuralConstraints(value: unknown): void {
    if (Array.isArray(value)) {
        value.forEach(applyStructuralConstraints);
        return;
    }
    if (!isRecord(value)) return;
    const properties = value.properties;
    if (isRecord(properties)) {
        for (const [propertyName, propertySchema] of Object.entries(properties)) {
            if (!isRecord(propertySchema)) {
                throw new TypeError(
                    `Classification JSON Schema property "${propertyName}" is not an object schema.`,
                );
            }
            applyPropertyStructuralConstraints(propertyName, propertySchema);
        }
        applyHashConstraints(value, properties);
        applyQuestionConstraints(value, properties);
        applyRepositoryTargetConstraints(value, properties);
        applyRuntimeMetricConstraints(value, properties);
        applyProjectExecutionProfileConstraints(value, properties);
        applyPreparedContextConstraints(value, properties);
        applyResolverReportConstraints(value, properties);
        applySourceReportConstraints(value, properties);
        applyConfidenceEvidenceConstraint(value, properties);
    }
    Object.values(value).forEach(applyStructuralConstraints);
}

function applyPropertyStructuralConstraints(
    propertyName: string,
    propertySchema: Record<string, unknown>,
): void {
    if (
        UNIQUE_ARRAY_PROPERTY_NAMES.has(propertyName)
        && propertySchema.type === 'array'
    ) {
        propertySchema.uniqueItems = true;
    }
    if (propertyName === 'choiceLabels' && propertySchema.type === 'array') {
        propertySchema.not = {minItems: 1, maxItems: 1};
    }
    if (propertyName === 'labels' && propertySchema.type === 'object') {
        propertySchema.maxProperties = 64;
    }
    if (propertyName === 'path' && propertySchema.type === 'string') {
        propertySchema.pattern = REPOSITORY_PATH_PATTERN;
    }
    if (propertyName === 'url' && propertySchema.type === 'string') {
        propertySchema.pattern = '^https://[^@/?#]+(?:[/?#]|$)';
    }
}

function applyHashConstraints(
    schema: Record<string, unknown>,
    properties: Record<string, unknown>,
): void {
    if (!hasProperties(properties, [
        'algorithm',
        'canonicalization',
        'digest',
        'valueType',
        'normalization',
        'effectiveSchemaId',
    ])) return;
    appendAllOf(schema,
        {
            if: {
                properties: {canonicalization: {const: 'utf8'}},
                required: ['canonicalization'],
            },
            then: {properties: {valueType: {const: 'string'}}},
        },
        {
            if: {
                properties: {normalization: {const: 'contract_normalized'}},
                required: ['normalization'],
            },
            then: {properties: {effectiveSchemaId: {type: 'string'}}},
            else: {properties: {effectiveSchemaId: {type: 'null'}}},
        },
    );
}

function applyQuestionConstraints(
    schema: Record<string, unknown>,
    properties: Record<string, unknown>,
): void {
    if (!hasProperties(properties, [
        'choices',
        'selectionMode',
        'minSelections',
        'maxSelections',
        'provenanceEvidenceIds',
        'targetPrincipals',
    ])) return;
    const choices = requireRecord(properties.choices, 'Question choices');
    choices.contains = {
        type: 'object',
        properties: {recommended: {const: true}},
        required: ['recommended'],
    };
    choices.minContains = 0;
    choices.maxContains = 1;
    appendAllOf(
        schema,
        questionModeConstraint('free_text', {
            choices: {maxItems: 0},
            minSelections: {type: 'null'},
            maxSelections: {type: 'null'},
        }),
        questionModeConstraint('single_choice', {
            choices: {minItems: 2},
            minSelections: {const: 1},
            maxSelections: {const: 1},
        }, ['choices']),
        questionModeConstraint('multiple_choice', {
            choices: {minItems: 2},
            minSelections: {type: 'integer', minimum: 1, maximum: 20},
            maxSelections: {type: 'integer', minimum: 1, maximum: 20},
        }, ['choices']),
    );
    for (let maximum = 1; maximum < 20; maximum += 1) {
        appendAllOf(schema, {
            if: {
                properties: {
                    selectionMode: {const: 'multiple_choice'},
                    maxSelections: {const: maximum},
                },
                required: ['selectionMode', 'maxSelections'],
            },
            then: {properties: {minSelections: {maximum}}},
        });
    }
    for (let choiceCount = 2; choiceCount < 20; choiceCount += 1) {
        appendAllOf(schema, {
            if: {
                properties: {
                    selectionMode: {const: 'multiple_choice'},
                    choices: {maxItems: choiceCount},
                },
                required: ['selectionMode', 'choices'],
            },
            then: {properties: {maxSelections: {maximum: choiceCount}}},
        });
    }
}

function questionModeConstraint(
    selectionMode: 'free_text' | 'single_choice' | 'multiple_choice',
    properties: Readonly<Record<string, unknown>>,
    required: readonly string[] = [],
): Readonly<Record<string, unknown>> {
    return {
        if: {
            properties: {selectionMode: {const: selectionMode}},
            required: ['selectionMode'],
        },
        then: {
            properties,
            ...(required.length > 0 ? {required} : {}),
        },
    };
}

function applyRepositoryTargetConstraints(
    schema: Record<string, unknown>,
    properties: Record<string, unknown>,
): void {
    if (!hasProperties(properties, [
        'targetRevision',
        'baseRevision',
        'resolvedTargetRevision',
        'resolvedBaseRevision',
        'resolutionSnapshotHash',
        'resolutionEvidenceIds',
    ])) return;
    appendAllOf(
        schema,
        {
            if: {
                properties: {resolutionSnapshotHash: {type: 'null'}},
                required: ['resolutionSnapshotHash'],
            },
            then: {
                properties: {
                    resolvedTargetRevision: {type: 'null'},
                    resolutionEvidenceIds: {maxItems: 0},
                },
            },
            else: {
                properties: {
                    resolvedTargetRevision: {not: {type: 'null'}},
                    resolutionEvidenceIds: {minItems: 1},
                },
            },
        },
        {
            if: {
                properties: {baseRevision: {type: 'null'}},
                required: ['baseRevision'],
            },
            then: {properties: {resolvedBaseRevision: {type: 'null'}}},
        },
        {
            if: {
                properties: {
                    baseRevision: {not: {type: 'null'}},
                    resolvedTargetRevision: {not: {type: 'null'}},
                },
                required: ['baseRevision', 'resolvedTargetRevision'],
            },
            then: {
                properties: {resolvedBaseRevision: {not: {type: 'null'}}},
            },
        },
    );
}

function applyRuntimeMetricConstraints(
    schema: Record<string, unknown>,
    properties: Record<string, unknown>,
): void {
    if (!hasProperties(properties, [
        'metricName',
        'aggregation',
        'windowStart',
        'windowEnd',
        'labels',
    ])) return;
    appendAllOf(schema, {
        if: {
            properties: {aggregation: {const: 'instant'}},
            required: ['aggregation'],
        },
        then: {
            properties: {
                windowStart: {type: 'null'},
                windowEnd: {type: 'null'},
            },
        },
        else: {
            properties: {
                windowStart: {not: {type: 'null'}},
                windowEnd: {not: {type: 'null'}},
            },
        },
    });
}

function applyProjectExecutionProfileConstraints(
    schema: Record<string, unknown>,
    properties: Record<string, unknown>,
): void {
    if (!hasProperties(properties, [
        'projectKind',
        'languageFamilies',
        'workspace',
        'targetPlatforms',
        'semanticNavigation',
        'toolchains',
    ])) return;
    const navigation = requireRecord(
        properties.semanticNavigation,
        'ProjectExecutionProfile semanticNavigation',
    );
    navigation.contains = {
        type: 'object',
        properties: {mode: {const: 'text_search'}},
        required: ['mode'],
    };
    navigation.minContains = 1;
    applyRootPathConstraint(properties);
    appendAllOf(schema, {
        if: {
            anyOf: [
                {
                    properties: {
                        projectKind: {
                            properties: {
                                value: {
                                    enum: ['firmware', 'embedded', 'hardware_interface'],
                                },
                            },
                            required: ['value'],
                        },
                    },
                    required: ['projectKind'],
                },
                {
                    properties: {
                        languageFamilies: {
                            contains: {enum: ['native', 'assembly', 'hdl']},
                        },
                    },
                    required: ['languageFamilies'],
                },
            ],
        },
        then: {properties: {targetPlatforms: {minItems: 1}}},
    });
}

function applyRootPathConstraint(properties: Record<string, unknown>): void {
    const workspace = requireRecord(
        properties.workspace,
        'ProjectExecutionProfile workspace',
    );
    const workspaceProperties = requireRecord(
        workspace.properties,
        'ProjectExecutionProfile workspace properties',
    );
    const rootPaths = requireRecord(
        workspaceProperties.rootPaths,
        'ProjectExecutionProfile rootPaths',
    );
    const items = requireRecord(
        rootPaths.items,
        'ProjectExecutionProfile rootPaths items',
    );
    const alternatives = requireArray(
        items.anyOf,
        'ProjectExecutionProfile rootPaths alternatives',
    );
    const repositoryPath = alternatives.find((alternative) =>
        isRecord(alternative) && alternative.type === 'string'
    );
    if (!isRecord(repositoryPath)) {
        throw new TypeError('ProjectExecutionProfile rootPaths lacks RepositoryPath.');
    }
    repositoryPath.pattern = REPOSITORY_PATH_PATTERN;
}

function applyPreparedContextConstraints(
    schema: Record<string, unknown>,
    properties: Record<string, unknown>,
): void {
    if (!hasProperties(properties, [
        'taskKey',
        'refreshReason',
        'revision',
        'supersedesSnapshotHash',
        'resolvers',
        'sources',
        'coverage',
    ])) return;
    appendAllOf(schema, {
        if: {
            properties: {refreshReason: {const: 'initial'}},
            required: ['refreshReason'],
        },
        then: {
            properties: {
                revision: {const: 1},
                supersedesSnapshotHash: {type: 'null'},
            },
        },
        else: {
            properties: {
                revision: {minimum: 2},
                supersedesSnapshotHash: {not: {type: 'null'}},
            },
        },
    });
}

function applyResolverReportConstraints(
    schema: Record<string, unknown>,
    properties: Record<string, unknown>,
): void {
    if (!hasProperties(properties, [
        'kind',
        'required',
        'status',
        'discoveredSourceIds',
        'limitation',
    ])) return;
    appendAllOf(schema, {
        if: {
            properties: {status: {const: 'completed'}},
            required: ['status'],
        },
        then: {properties: {limitation: {type: 'null'}}},
        else: {properties: {limitation: {not: {type: 'null'}}}},
    });
}

function applySourceReportConstraints(
    schema: Record<string, unknown>,
    properties: Record<string, unknown>,
): void {
    if (!hasProperties(properties, [
        'role',
        'reference',
        'origin',
        'required',
        'status',
        'evidenceIds',
        'summary',
        'limitation',
    ])) return;
    appendAllOf(
        schema,
        {
            if: {
                properties: {status: {enum: ['missing', 'denied']}},
                required: ['status'],
            },
            then: {properties: {evidenceIds: {maxItems: 0}}},
            else: {properties: {evidenceIds: {minItems: 1}}},
        },
        {
            if: {
                properties: {status: {const: 'collected'}},
                required: ['status'],
            },
            then: {properties: {limitation: {type: 'null'}}},
            else: {properties: {limitation: {not: {type: 'null'}}}},
        },
    );
}

function applyConfidenceEvidenceConstraint(
    schema: Record<string, unknown>,
    properties: Record<string, unknown>,
): void {
    const evidenceProperty = selectConfidenceEvidenceProperty(properties);
    if (evidenceProperty === null) return;
    appendAllOf(schema, {
        if: {
            properties: {
                confidence: {
                    enum: ['high', 'very_high'],
                },
            },
            required: ['confidence'],
        },
        then: {
            properties: {
                [evidenceProperty]: {
                    minItems: 1,
                },
            },
            required: [evidenceProperty],
        },
    });
}

function selectConfidenceEvidenceProperty(
    properties: Record<string, unknown>,
): 'evidenceIndices' | 'evidences' | null {
    if (!Object.prototype.hasOwnProperty.call(properties, 'confidence')) {
        return null;
    }
    if (Object.prototype.hasOwnProperty.call(properties, 'evidenceIndices')) {
        return 'evidenceIndices';
    }
    if (Object.prototype.hasOwnProperty.call(properties, 'evidences')) {
        return 'evidences';
    }
    return null;
}

function appendAllOf(
    schema: Record<string, unknown>,
    ...constraints: readonly Readonly<Record<string, unknown>>[]
): void {
    const allOf = Array.isArray(schema.allOf) ? schema.allOf : [];
    allOf.push(...constraints);
    schema.allOf = allOf;
}

function hasProperties(
    properties: Record<string, unknown>,
    names: readonly string[],
): boolean {
    return names.every((name) =>
        Object.prototype.hasOwnProperty.call(properties, name)
    );
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
    if (!isRecord(value)) throw new TypeError(`${label} must be an object.`);
    return value;
}

function requireArray(value: unknown, label: string): unknown[] {
    if (!Array.isArray(value)) throw new TypeError(`${label} must be an array.`);
    return value;
}

function cloneJsonObject(
    value: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
    return Object.fromEntries(Object.entries(value).map(([key, nested]) => [
        key,
        cloneJsonValue(nested),
    ]));
}

function cloneJsonValue(value: unknown): unknown {
    if (
        value === null
        || typeof value === 'string'
        || typeof value === 'number'
        || typeof value === 'boolean'
    ) {
        return value;
    }
    if (Array.isArray(value)) return value.map(cloneJsonValue);
    if (isRecord(value)) return cloneJsonObject(value);
    throw new TypeError(`Classification JSON Schema contains non-JSON ${typeof value}.`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

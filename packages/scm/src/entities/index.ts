import {CODEBASE_KNOWLEDGE_ENTITY} from './codebase-knowledge.entity';
import {SCM_REPOSITORY_ENTITY} from './scm-repository.entity';
import {SCM_REVIEW_RECORD_ENTITY} from './scm-review-record.entity';

export {CODEBASE_KNOWLEDGE_ENTITY} from './codebase-knowledge.entity';
export {SCM_REPOSITORY_ENTITY} from './scm-repository.entity';
export {SCM_REVIEW_RECORD_ENTITY} from './scm-review-record.entity';
export {SCM_MEMORY_RELATIONS} from './scm-relations';

export const SCM_MEMORY_ENTITIES = Object.freeze([
    SCM_REPOSITORY_ENTITY,
    CODEBASE_KNOWLEDGE_ENTITY,
    SCM_REVIEW_RECORD_ENTITY,
]);

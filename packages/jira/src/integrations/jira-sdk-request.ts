import type {Version3Models} from 'jira.js' with {"resolution-mode": "import"};
import type {AdfDocument} from '../domain/jira-value.utils';

function toJiraDocument(document: AdfDocument): Version3Models.Document {
    return {
        type: document.type,
        version: document.version,
        content: document.content.map((paragraph) => ({
            type: paragraph.type,
            content: paragraph.content.map((text) => ({
                type: text.type,
                text: text.text,
            })),
        })),
    };
}

export {toJiraDocument};

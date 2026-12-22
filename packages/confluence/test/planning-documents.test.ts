import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
    ConfluenceReadToolProvider,
    pageIdFromUrl,
    toPlainText,
} from '../src/tools/tool-read-provider';
import type {ConfluenceClientService} from '../src/integrations';
import {ConfluenceDiagramRendererService} from '../src/integrations/diagram-renderer';

type Page = {title: string; body: string};

function service(pages: Record<string, Page>): ConfluenceReadToolProvider {
    const client = {
        getPage: (pageId: string) => {
            const page = pages[pageId];
            if (page === undefined) return Promise.reject(new Error('not found'));
            return Promise.resolve(page);
        },
    } as unknown as ConfluenceClientService;
    return new ConfluenceReadToolProvider(client, new ConfluenceDiagramRendererService());
}

function context(): Parameters<ConfluenceReadToolProvider['fetchPlanningDocuments']>[1] {
    return {} as Parameters<ConfluenceReadToolProvider['fetchPlanningDocuments']>[1];
}

void test('a page id is taken from the URL only when the URL carries one', () => {
    assert.equal(pageIdFromUrl('https://w.example.com/wiki/spaces/ENG/pages/123/Design'), '123');
    assert.equal(pageIdFromUrl('https://w.example.com/pages/viewpage.action?pageId=456'), '456');
    assert.equal(pageIdFromUrl('https://w.example.com/rest/api/content/789'), '789');
    // A slug carries no id, and guessing one would fetch the wrong page.
    assert.equal(pageIdFromUrl('https://w.example.com/display/ENG/Design+Doc'), null);
});

void test('storage markup becomes readable text', () => {
    assert.equal(
        toPlainText('<p>First</p><p>Second&nbsp;line</p><ul><li>a</li><li>b</li></ul>'),
        'First\nSecond line\na\nb',
    );
    assert.equal(toPlainText('<p>5 &lt; 7 &amp;&amp; 8 &gt; 3</p>'), '5 < 7 && 8 > 3');
});

void test('an unreadable page is reported rather than fatal', async () => {
    const result = await service({
        '123': {title: 'Design', body: '<p>The publisher retries.</p>'},
    }).fetchPlanningDocuments({
        sources: [
            {title: 'Design', url: 'https://w.example.com/wiki/pages/123'},
            {title: 'Gone', url: 'https://w.example.com/wiki/pages/999'},
            {title: 'Slug only', url: 'https://w.example.com/display/ENG/Doc'},
        ],
        maxDocuments: 16,
    }, context());

    assert.deepEqual(result.documents, [{
        title: 'Design',
        url: 'https://w.example.com/wiki/pages/123',
        content: 'The publisher retries.',
    }]);
    assert.deepEqual(result.unreadable, [
        'https://w.example.com/wiki/pages/999',
        'https://w.example.com/display/ENG/Doc (no page id in the URL)',
    ]);
});

void test('the document budget is honoured', async () => {
    const pages = Object.fromEntries(
        [1, 2, 3].map((index) => [String(index), {title: `P${index}`, body: '<p>x</p>'}]),
    );
    const result = await service(pages).fetchPlanningDocuments({
        sources: [1, 2, 3].map((index) => ({
            title: `P${index}`,
            url: `https://w.example.com/wiki/pages/${index}`,
        })),
        maxDocuments: 2,
    }, context());
    assert.equal(result.documents.length, 2);
});

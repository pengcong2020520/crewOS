import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { Client } from '@larksuiteoapi/node-sdk';

test('pinned Feishu SDK serializes a PNG Buffer as docx_image multipart and unwraps file_token', async () => {
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
  let requests = 0;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      requests++;
      const body = Buffer.concat(chunks);
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/open-apis/drive/v1/medias/upload_all');
      assert.match(request.headers['content-type'] ?? '', /^multipart\/form-data; boundary=/);
      for (const field of ['file_name', 'parent_type', 'parent_node', 'size', 'file', 'docx_image', 'image-block']) {
        assert.equal(body.includes(field), true, `missing multipart field ${field}`);
      }
      assert.equal(body.includes(png), true);
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ code: 0, data: { file_token: 'fake-file-token' } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('TEST_SERVER_ADDRESS_MISSING');
    const quiet = { error() {}, warn() {}, info() {}, debug() {}, trace() {} };
    const client = new Client({ appId: 'test', appSecret: 'test', domain: `http://127.0.0.1:${address.port}`, disableTokenCache: true, logger: quiet });
    const result = await client.drive.v1.media.uploadAll({ data: {
      file_name: 'diagram.png', parent_type: 'docx_image', parent_node: 'image-block', size: png.length, file: png,
    } });
    assert.equal(result?.file_token, 'fake-file-token');
    assert.equal(requests, 1);
  } finally { server.close(); }
});

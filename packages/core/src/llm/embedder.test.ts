import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CachedEmbedder, EmbeddingError, OpenAiCompatEmbedder } from './embedder.js';
import { FakeEmbedder } from './fake.js';

describe('Embedder batching, dimension check, and caching', () => {
  let server: http.Server;
  let baseURL: string;
  let returnedDim = 4;
  let requestBatches: string[][] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString()) as { input: string[] };
        requestBatches.push(payload.input);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: payload.input.map((_text, index) => ({
              index,
              embedding: new Array<number>(returnedDim).fill(0.5),
            })),
          }),
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as AddressInfo;
    baseURL = `http://127.0.0.1:${addr.port}/v1`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  });

  it('splits inputs into batches and preserves order', async () => {
    returnedDim = 4;
    requestBatches = [];
    const embedder = new OpenAiCompatEmbedder({
      baseURL,
      model: 'nomic-embed-text',
      expectedDimension: 4,
      batchSize: 2,
    });

    const vectors = await embedder.embed(['a', 'b', 'c', 'd', 'e']);
    expect(vectors).toHaveLength(5);
    expect(requestBatches).toEqual([['a', 'b'], ['c', 'd'], ['e']]);
  });

  it('throws EmbeddingError on dimension mismatch', async () => {
    returnedDim = 8;
    const embedder = new OpenAiCompatEmbedder({
      baseURL,
      model: 'nomic-embed-text',
      expectedDimension: 4,
    });

    await expect(embedder.embed(['hello'])).rejects.toMatchObject({
      code: 'EMBEDDING_DIMENSION_MISMATCH',
    });
    await expect(embedder.embed(['hello'])).rejects.toBeInstanceOf(EmbeddingError);
  });

  it('avoids underlying embedder calls on cache hits', async () => {
    const fake = new FakeEmbedder(8);
    const cached = new CachedEmbedder(fake);

    const first = await cached.embed(['alpha', 'beta']);
    const second = await cached.embed(['alpha', 'gamma', 'beta']);

    expect(first).toHaveLength(2);
    expect(second).toHaveLength(3);
    expect(second[0]).toEqual(first[0]);
    expect(second[2]).toEqual(first[1]);
    // Second call only embedded 'gamma'
    expect(fake.callCount).toBe(2);
    expect(fake.embeddedTexts).toEqual(['alpha', 'beta', 'gamma']);
  });
});

import { describe, expect, it } from 'vitest';
import { withParsedTree } from '../parsing/grammar-loader.js';
import { defaultLanguageRegistry } from '../parsing/registry.js';
import type { SupportedParseLanguage } from '../parsing/types.js';
import type { SymbolNodeInput } from './call-resolver.js';
import { ImportResolver } from './import-resolver.js';
import {
  type FileInheritanceInput,
  buildInheritanceEdges,
  extractInheritanceFromAst,
} from './inheritance-edges.js';

async function buildInput(
  filePath: string,
  language: SupportedParseLanguage,
  source: string,
): Promise<FileInheritanceInput> {
  const parsed = await withParsedTree(language, source, (rootNode) => {
    const adapter = defaultLanguageRegistry.get(language);
    const ctx = { filePath, language, source, rootNode };
    const parsedSymbols = adapter.extractSymbols(ctx);
    const parsedImports = adapter.extractImports(ctx);
    const relations = extractInheritanceFromAst(language, rootNode);

    const symbols: SymbolNodeInput[] = parsedSymbols.map((s) => ({
      symbolId: `${filePath}::${s.qualifiedName}`,
      fileId: filePath,
      filePath,
      name: s.name,
      qualifiedName: s.qualifiedName,
      kind: s.kind,
      parentQualifiedName: s.parentQualifiedName,
      exported: s.exported,
    }));

    return {
      fileId: filePath,
      repoId: 'repo-inh',
      path: filePath,
      language,
      relations,
      symbols,
      imports: parsedImports,
    };
  });
  return parsed.value;
}

describe('buildInheritanceEdges', () => {
  it('extracts TS extends/implements edges, multiple interfaces, and records unresolved/external bases', async () => {
    const baseSource = `
export interface Serializable { serialize(): string; }
export interface Loggable { log(): void; }
export class BaseEntity {}
`;
    const childSource = `
import { BaseEntity, type Serializable, type Loggable } from './base';
import { ExternalBase } from 'some-lib';

export interface RichSerializable extends Serializable, Loggable {}

export class UserEntity extends BaseEntity implements Serializable, Loggable {}

export class PluginEntity extends ExternalBase {}

export class MissingBaseEntity extends UnknownBase {}
`;

    const files = [
      await buildInput('src/base.ts', 'ts', baseSource),
      await buildInput('src/child.ts', 'ts', childSource),
    ];
    const resolver = new ImportResolver({ repoFiles: ['src/base.ts', 'src/child.ts'] });
    const result = buildInheritanceEdges('repo-inh', files, resolver);

    expect(
      result.edges.map((e) => ({
        src: e.srcId,
        dst: e.dstId,
        kind: e.kind,
        confidence: e.confidence,
      })),
    ).toEqual([
      {
        src: 'src/child.ts::RichSerializable',
        dst: 'src/base.ts::Serializable',
        kind: 'extends',
        confidence: 0.95,
      },
      {
        src: 'src/child.ts::RichSerializable',
        dst: 'src/base.ts::Loggable',
        kind: 'extends',
        confidence: 0.95,
      },
      {
        src: 'src/child.ts::UserEntity',
        dst: 'src/base.ts::BaseEntity',
        kind: 'extends',
        confidence: 0.95,
      },
      {
        src: 'src/child.ts::UserEntity',
        dst: 'src/base.ts::Serializable',
        kind: 'implements',
        confidence: 0.95,
      },
      {
        src: 'src/child.ts::UserEntity',
        dst: 'src/base.ts::Loggable',
        kind: 'implements',
        confidence: 0.95,
      },
    ]);

    expect(result.unresolved).toEqual([
      {
        filePath: 'src/child.ts',
        childQualifiedName: 'PluginEntity',
        baseName: 'ExternalBase',
        kind: 'extends',
        line: 9,
        externalPackage: 'some-lib',
      },
      {
        filePath: 'src/child.ts',
        childQualifiedName: 'MissingBaseEntity',
        baseName: 'UnknownBase',
        kind: 'extends',
        line: 11,
      },
    ]);
  });

  it('handles Python multiple inheritance and records external bases', async () => {
    const pySource = `
from pydantic import BaseModel

class MixinA:
    pass

class MixinB:
    pass

class Combined(MixinA, MixinB, metaclass=type):
    pass

class UserSchema(BaseModel):
    pass
`;

    const files = [await buildInput('app/models.py', 'python', pySource)];
    const resolver = new ImportResolver({ repoFiles: ['app/models.py'] });
    const result = buildInheritanceEdges('repo-py', files, resolver);

    expect(
      result.edges.map((e) => ({
        src: e.srcId,
        dst: e.dstId,
        kind: e.kind,
        confidence: e.confidence,
      })),
    ).toEqual([
      {
        src: 'app/models.py::Combined',
        dst: 'app/models.py::MixinA',
        kind: 'extends',
        confidence: 1.0,
      },
      {
        src: 'app/models.py::Combined',
        dst: 'app/models.py::MixinB',
        kind: 'extends',
        confidence: 1.0,
      },
    ]);

    expect(result.unresolved).toEqual([
      {
        filePath: 'app/models.py',
        childQualifiedName: 'UserSchema',
        baseName: 'BaseModel',
        kind: 'extends',
        line: 13,
        externalPackage: 'pydantic',
      },
    ]);
  });
});

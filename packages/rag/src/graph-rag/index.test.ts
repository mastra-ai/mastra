import { describe, it, expect, vi, beforeEach } from 'vitest';

import type { GraphChunk, GraphEdge, GraphEmbedding, GraphNode } from './index';
import { GraphRAG } from './index';

describe('GraphRAG', () => {
  beforeEach(() => {
    vi.clearAllMocks(); // Clear any mock state before each test
  });

  describe('addNode', () => {
    it('should throw an error if node does not have an embedding', () => {
      const graph = new GraphRAG();
      const node = {
        id: '1',
        content: 'Node 1',
      };
      expect(() => graph.addNode(node)).toThrow('Node must have an embedding');
    });

    it('should throw an error if node embedding dimension is not equal to the graph dimension', () => {
      const graph = new GraphRAG(2);
      const node: GraphNode = {
        id: '1',
        content: 'Node 1',
        embedding: [1, 2, 3],
      };
      expect(() => graph.addNode(node)).toThrow('Embedding dimension must be 2');
    });

    it.each([NaN, Infinity, -Infinity])('rejects a node embedding containing %s (#29609)', component => {
      const graph = new GraphRAG(2);
      expect(() => graph.addNode({ id: '1', content: 'Node 1', embedding: [component, 1] })).toThrow(
        'Embedding must contain only finite numbers',
      );
      expect(graph.getNodes()).toEqual([]);
    });

    it('rejects an embedding with a missing component (#29609)', () => {
      const graph = new GraphRAG(2);
      expect(() => graph.addNode({ id: '1', content: 'Node 1', embedding: [, 1] })).toThrow(
        'Embedding must contain only finite numbers',
      );
      expect(graph.getNodes()).toEqual([]);
    });

    it('keeps a valid embedding after the caller mutates the added node (#29609)', () => {
      const graph = new GraphRAG(2);
      const node = { id: '1', content: 'Node 1', embedding: [1, 0] };
      graph.addNode(node);
      node.embedding[0] = NaN;
      node.embedding = [NaN, 0];
      expect(graph.query({ query: [1, 0] })[0]).toMatchObject({ id: '1', score: 1 });
    });

    it('keeps a valid embedding after a caller mutates getNodes results (#29609)', () => {
      const graph = new GraphRAG(2);
      graph.addNode({ id: '1', content: 'Node 1', embedding: [1, 0] });
      const node = graph.getNodes()[0]!;
      node.embedding![0] = NaN;
      node.embedding = [NaN, 0];
      expect(graph.query({ query: [1, 0] })[0]).toMatchObject({ id: '1', score: 1 });
    });

    it('should add a node to the graph', () => {
      const graph = new GraphRAG(3);
      const node = {
        id: '1',
        content: 'Node 1',
        embedding: [1, 2, 3],
      };
      graph.addNode(node);
      expect(graph['nodes'].size).toBe(1);
    });
  });

  describe('addEdge', () => {
    it('should throw an error if either source or target node does not exist', () => {
      const graph = new GraphRAG();
      const edge: GraphEdge = {
        source: '1',
        target: '2',
        weight: 0.5,
        type: 'semantic',
      };
      expect(() => graph.addEdge(edge)).toThrow('Both source and target nodes must exist');
    });

    it('should add an edge between two nodes', () => {
      const graph = new GraphRAG(3);
      const node1: GraphNode = {
        id: '1',
        content: 'Node 1',
        embedding: [1, 2, 3],
      };
      const node2: GraphNode = {
        id: '2',
        content: 'Node 2',
        embedding: [4, 5, 6],
      };
      graph.addNode(node1);
      graph.addNode(node2);
      const edge: GraphEdge = {
        source: '1',
        target: '2',
        weight: 0.5,
        type: 'semantic',
      };
      graph.addEdge(edge);
      expect(graph.getEdges()).toEqual([edge, { ...edge, source: '2', target: '1' }]);
    });

    it('stores a self-link only once in edges and snapshots (#29365)', () => {
      const graph = new GraphRAG(2);
      graph.addNode({ id: 'a', content: 'Node A', embedding: [1, 0] });
      const edge: GraphEdge = { source: 'a', target: 'a', weight: 0.5, type: 'semantic' };

      graph.addEdge(edge);

      expect(graph.getEdges()).toEqual([edge]);
      expect(graph.getEdgesByType('semantic')).toEqual([edge]);
      expect(graph.serialize().edges).toEqual([edge]);
      expect(GraphRAG.deserialize(graph.serialize()).getEdges()).toEqual([edge]);
    });

    it('rejects nonfinite weights without adding either direction of the edge (#29876)', () => {
      const graph = new GraphRAG(2);
      graph.addNode({ id: 'a', content: 'A', embedding: [1, 0] });
      graph.addNode({ id: 'b', content: 'B', embedding: [0, 1] });

      for (const weight of [NaN, Infinity, -Infinity]) {
        expect(() => graph.addEdge({ source: 'a', target: 'b', weight, type: 'semantic' })).toThrow(
          'Edge weight must be a finite number',
        );
        expect(graph.getEdges()).toEqual([]);
      }

      for (const weight of [0, -1, 1]) {
        graph.addEdge({ source: 'a', target: 'b', weight, type: 'semantic' });
      }
      expect(graph.getEdges().map(edge => edge.weight)).toEqual([0, 0, -1, -1, 1, 1]);
    });
  });

  describe('createGraph', () => {
    it("chunks and embeddings can't be empty", () => {
      const graph = new GraphRAG(3);
      const chunks: GraphChunk[] = [];
      const embeddings: GraphEmbedding[] = [];
      expect(() => graph.createGraph(chunks, embeddings)).toThrowError(
        'Chunks and embeddings arrays must not be empty',
      );
    });
    it('chunks and embeddings must have the same length', () => {
      const graph = new GraphRAG(3);
      const chunks: GraphChunk[] = [
        {
          text: 'Chunk 1',
          metadata: {},
        },
        {
          text: 'Chunk 2',
          metadata: {},
        },
      ];
      const embeddings: GraphEmbedding[] = [
        {
          vector: [1, 2, 3],
        },
      ];
      expect(() => graph.createGraph(chunks, embeddings)).toThrowError(
        'Chunks and embeddings must have the same length',
      );
    });
    it('should return the top ranked nodes', () => {
      const results = [
        {
          metadata: {
            text: 'Chunk 1',
          },
          vector: [1, 2, 3],
        },
        {
          metadata: {
            text: 'Chunk 2',
          },
          vector: [4, 5, 6],
        },
        {
          metadata: {
            text: 'Chunk 3',
          },
          vector: [7, 8, 9],
        },
      ];

      const chunks = results.map(result => ({
        text: result?.metadata?.text,
        metadata: result.metadata,
      }));
      const embeddings = results.map(result => ({
        vector: result.vector,
      }));

      const graph = new GraphRAG(3);
      graph.createGraph(chunks, embeddings);

      const nodes = graph.getNodes();
      expect(nodes.length).toBe(3);
      expect(nodes[0]?.id).toBe('0');
      expect(nodes[1]?.id).toBe('1');
      expect(nodes[2]?.id).toBe('2');

      const edges = graph.getEdges();
      expect(edges.length).toBe(6);
    });

    it('replaces old nodes and edges when rebuilding with fewer chunks (#29364)', () => {
      const graph = new GraphRAG(2);
      graph.createGraph(
        [
          { text: 'old A', metadata: {} },
          { text: 'old B', metadata: {} },
        ],
        [{ vector: [1, 0] }, { vector: [1, 0] }],
      );
      graph.createGraph([{ text: 'new', metadata: {} }], [{ vector: [0, 1] }]);

      expect(graph.getNodes().map(node => node.content)).toEqual(['new']);
      expect(graph.getEdges()).toEqual([]);
      expect(graph.query({ query: [1, 0], topK: 5 }).map(node => node.content)).toEqual(['new']);
    });

    it('keeps the previous graph when a rebuild has an invalid embedding (#29364)', () => {
      const graph = new GraphRAG(2);
      graph.createGraph(
        [
          { text: 'old A', metadata: {} },
          { text: 'old B', metadata: {} },
        ],
        [{ vector: [1, 0] }, { vector: [1, 0] }],
      );
      const previousNodes = graph.getNodes();
      const previousEdges = graph.getEdges();

      expect(() =>
        graph.createGraph(
          [
            { text: 'new A', metadata: {} },
            { text: 'new B', metadata: {} },
          ],
          [{ vector: [0, 1] }, { vector: [0] }],
        ),
      ).toThrow('Embedding dimension must be 2');
      expect(graph.getNodes()).toEqual(previousNodes);
      expect(graph.getEdges()).toEqual(previousEdges);
    });

    it('rejects nonfinite embeddings when creating a graph (#29609)', () => {
      const graph = new GraphRAG(2);
      expect(() => graph.createGraph([{ text: 'Chunk 1', metadata: {} }], [{ vector: [1, Infinity] }])).toThrow(
        'Embedding must contain only finite numbers',
      );
      expect(graph.getNodes()).toEqual([]);
    });

    it('keeps a valid embedding after the caller mutates createGraph input (#29609)', () => {
      const graph = new GraphRAG(2);
      const embeddings = [{ vector: [1, 0] }];
      graph.createGraph([{ text: 'Chunk 1', metadata: {} }], embeddings);
      embeddings[0]!.vector[0] = NaN;
      expect(graph.query({ query: [1, 0] })[0]).toMatchObject({ id: '0', score: 1 });
    });
  });

  describe('query', () => {
    it("query embedding can't be empty", () => {
      const graph = new GraphRAG(3);
      const queryEmbedding: number[] = [];
      expect(() => graph.query({ query: queryEmbedding, topK: 2, randomWalkSteps: 3, restartProb: 0.1 })).toThrowError(
        `Query embedding must have dimension 3`,
      );
    });

    it.each([NaN, Infinity, -Infinity])('rejects a query embedding containing %s (#29609)', component => {
      const graph = new GraphRAG(2);
      graph.addNode({ id: '1', content: 'Node 1', embedding: [1, 0] });
      expect(() => graph.query({ query: [component, 0] })).toThrow('Query embedding must contain only finite numbers');
      expect(graph.query({ query: [1, 0] })[0]).toMatchObject({ id: '1', score: 1 });
    });

    it('rejects a sparse query embedding (#29609)', () => {
      const graph = new GraphRAG(2);
      graph.addNode({ id: '1', content: 'Node 1', embedding: [1, 0] });
      expect(() => graph.query({ query: [, 1] })).toThrow('Query embedding must contain only finite numbers');
    });

    it('topK must be a positive integer', () => {
      const graph = new GraphRAG(3);
      const queryEmbedding = [1, 2, 3];
      const topK = 0;
      expect(() => graph.query({ query: queryEmbedding, topK, randomWalkSteps: 3, restartProb: 0.1 })).toThrowError(
        'TopK must be a positive integer',
      );
    });

    it('randomWalkSteps must be a positive integer', () => {
      const graph = new GraphRAG(3);
      const queryEmbedding = [1, 2, 3];
      const topK = 2;
      const randomWalkSteps = 0;
      expect(() => graph.query({ query: queryEmbedding, topK, randomWalkSteps, restartProb: 0.1 })).toThrowError(
        'Random walk steps must be a positive integer',
      );
    });

    it('restartProb must be between 0 and 1', () => {
      const graph = new GraphRAG(3);
      const queryEmbedding = [1, 2, 3];
      const topK = 2;
      const randomWalkSteps = 3;
      const restartProb = -0.1;
      expect(() => graph.query({ query: queryEmbedding, topK, randomWalkSteps, restartProb })).toThrowError(
        'Restart probability must be between 0 and 1',
      );
    });

    // Invalid controls must fail even when an empty graph would otherwise skip retrieval and walking. (#29608)
    it.each([
      ['NaN topK', { topK: NaN }, 'TopK must be a positive integer'],
      ['infinite topK', { topK: Infinity }, 'TopK must be a positive integer'],
      ['fractional topK', { topK: 1.5 }, 'TopK must be a positive integer'],
      ['NaN random walk steps', { randomWalkSteps: NaN }, 'Random walk steps must be a positive integer'],
      ['infinite random walk steps', { randomWalkSteps: Infinity }, 'Random walk steps must be a positive integer'],
      ['fractional random walk steps', { randomWalkSteps: 1.5 }, 'Random walk steps must be a positive integer'],
      ['NaN restart probability', { restartProb: NaN }, 'Restart probability must be between 0 and 1'],
      ['infinite restart probability', { restartProb: Infinity }, 'Restart probability must be between 0 and 1'],
      [
        'negative infinite restart probability',
        { restartProb: -Infinity },
        'Restart probability must be between 0 and 1',
      ],
    ] as const)('rejects %s', (_description, options, error) => {
      const graph = new GraphRAG(2);
      expect(() => graph.query({ query: [1, 0], ...options })).toThrowError(error);
    });

    it('should apply metadata filters correctly', () => {
      const graph = new GraphRAG(3);

      graph.addNode({
        id: '1',
        content: 'Node 1',
        embedding: [1, 2, 3],
        metadata: { type: 'a' },
      });
      graph.addNode({
        id: '2',
        content: 'Node 2',
        embedding: [4, 5, 6],
        metadata: { type: 'b' },
      });

      const results = graph.query({
        query: [1, 2, 3],
        topK: 10,
        randomWalkSteps: 5,
        restartProb: 0.2,
        filter: { type: 'a' },
      });

      expect(results.length).toBe(1);
      expect(results[0]?.id).toBe('1');
    });

    it('should return empty array when no nodes match the filter', () => {
      const graph = new GraphRAG(3);

      graph.addNode({
        id: '1',
        content: 'Node 1',
        embedding: [1, 2, 3],
        metadata: { type: 'a' },
      });

      const results = graph.query({
        query: [1, 2, 3],
        topK: 10,
        randomWalkSteps: 5,
        restartProb: 0.2,
        filter: { type: 'nonexistent' },
      });

      expect(results.length).toBe(0);
    });

    it('should apply multiple metadata filter keys correctly', () => {
      const graph = new GraphRAG(3);

      graph.addNode({
        id: '1',
        content: 'Node 1',
        embedding: [1, 2, 3],
        metadata: { type: 'a', source: 'x' },
      });

      graph.addNode({
        id: '2',
        content: 'Node 2',
        embedding: [4, 5, 6],
        metadata: { type: 'a', source: 'y' },
      });

      const results = graph.query({
        query: [1, 2, 3],
        topK: 10,
        randomWalkSteps: 5,
        restartProb: 0.2,
        filter: { type: 'a', source: 'x' },
      });

      expect(results.length).toBe(1);
      expect(results[0]?.id).toBe('1');
    });

    it('should return all nodes when filter is an empty object', () => {
      const graph = new GraphRAG(3);

      graph.addNode({
        id: '1',
        content: 'Node 1',
        embedding: [1, 2, 3],
        metadata: { type: 'a' },
      });

      graph.addNode({
        id: '2',
        content: 'Node 2',
        embedding: [4, 5, 6],
        metadata: { type: 'b' },
      });

      const results = graph.query({
        query: [1, 2, 3],
        topK: 10,
        randomWalkSteps: 5,
        restartProb: 0.2,
        filter: {}, // no filters → return all
      });

      expect(results.length).toBe(2);
    });
    it('should not include unfiltered neighbors in the final results', () => {
      const graph = new GraphRAG(3);

      graph.addNode({
        id: '1',
        content: 'Node 1',
        embedding: [1, 2, 3],
        metadata: { type: 'a' },
      });

      graph.addNode({
        id: '2',
        content: 'Node 2',
        embedding: [4, 5, 6],
        metadata: { type: 'b' },
      });

      graph.addEdge({
        source: '1',
        target: '2',
        weight: 1,
        type: 'semantic',
      });

      const results = graph.query({
        query: [1, 2, 3],
        topK: 10,
        randomWalkSteps: 10,
        restartProb: 0.1,
        filter: { type: 'a' },
      });

      expect(results.some(n => n.id === '2')).toBe(false);
      expect(results.length).toBe(1);
      expect(results[0].id).toBe('1');
    });

    it('should return the top ranked nodes', () => {
      const graph = new GraphRAG(3);
      const node1: GraphNode = {
        id: '1',
        content: 'Node 1',
        embedding: [1, 2, 3],
      };
      const node2: GraphNode = {
        id: '2',
        content: 'Node 2',
        embedding: [11, 12, 13],
      };
      const node3: GraphNode = {
        id: '3',
        content: 'Node 3',
        embedding: [21, 22, 23],
      };
      graph.addNode(node1);
      graph.addNode(node2);
      graph.addNode(node3);
      graph.addEdge({
        source: '1',
        target: '2',
        weight: 0.5,
        type: 'semantic',
      });
      graph.addEdge({
        source: '2',
        target: '3',
        weight: 0.7,
        type: 'semantic',
      });

      const queryEmbedding = [15, 16, 17];
      const topK = 2;
      const randomWalkSteps = 3;
      const restartProb = 0.1;
      const rerankedResults = graph.query({ query: queryEmbedding, topK, randomWalkSteps, restartProb });

      expect(rerankedResults.length).toBe(2);
    });
  });

  describe('serialize / deserialize', () => {
    const buildGraph = () => {
      const graph = new GraphRAG(3, 0.5);
      const chunks: GraphChunk[] = [
        { text: 'Chunk 1', metadata: { source: 'a' } },
        { text: 'Chunk 2', metadata: { source: 'b' } },
        { text: 'Chunk 3', metadata: { source: 'c' } },
      ];
      const embeddings: GraphEmbedding[] = [{ vector: [1, 2, 3] }, { vector: [1, 2, 4] }, { vector: [10, 1, 1] }];
      graph.createGraph(chunks, embeddings);
      return graph;
    };

    it('should capture nodes, edges, dimension and threshold', () => {
      const graph = buildGraph();
      const snapshot = graph.serialize();

      expect(snapshot.version).toBe(1);
      expect(snapshot.dimension).toBe(3);
      expect(snapshot.threshold).toBe(0.5);
      expect(snapshot.nodes).toEqual(graph.getNodes());
      expect(snapshot.edges).toEqual(graph.getEdges());
    });

    it('should produce a snapshot that is JSON safe', () => {
      const graph = buildGraph();
      expect(() => JSON.stringify(graph.serialize())).not.toThrow();
    });

    it('should deep copy so mutating the snapshot does not affect the graph', () => {
      const graph = buildGraph();
      const snapshot = graph.serialize();

      snapshot.nodes[0]!.embedding![0] = 999;
      snapshot.nodes[0]!.content = 'mutated';
      snapshot.nodes[0]!.metadata!.source = 'mutated';
      snapshot.edges[0]!.weight = 999;

      expect(graph.getNodes()[0]!.embedding![0]).toBe(1);
      expect(graph.getNodes()[0]!.content).toBe('Chunk 1');
      expect(graph.getNodes()[0]!.metadata!.source).toBe('a');
      expect(graph.getEdges()[0]!.weight).not.toBe(999);
    });

    it('should deep copy nested node metadata', () => {
      const graph = new GraphRAG(3, 0.5);
      graph.createGraph([{ text: 'Chunk 1', metadata: { nested: { tags: ['a'] } } }], [{ vector: [1, 2, 3] }]);

      const snapshot = graph.serialize();
      snapshot.nodes[0]!.metadata!.nested.tags.push('mutated');

      expect(graph.getNodes()[0]!.metadata!.nested.tags).toEqual(['a']);
    });

    it('should round trip through JSON without changing graph state', () => {
      const graph = buildGraph();
      const restored = GraphRAG.deserialize(JSON.parse(JSON.stringify(graph.serialize())));

      expect(restored.getNodes()).toEqual(graph.getNodes());
      expect(restored.getEdges()).toEqual(graph.getEdges());
      expect(restored.getEdges().length).toBe(graph.getEdges().length);
      expect(restored.serialize()).toEqual(graph.serialize());
    });

    it('should return the same query results as the original graph', () => {
      const graph = buildGraph();
      const restored = GraphRAG.deserialize(JSON.parse(JSON.stringify(graph.serialize())));

      const queryArgs = { query: [1, 2, 3], topK: 3, randomWalkSteps: 5, restartProb: 0.1 };

      vi.spyOn(Math, 'random').mockReturnValue(0.42);
      const original = graph.query(queryArgs);
      const reloaded = restored.query(queryArgs);
      vi.mocked(Math.random).mockRestore();

      expect(reloaded.map(node => node.id)).toEqual(original.map(node => node.id));
      expect(reloaded.map(node => node.score)).toEqual(original.map(node => node.score));
    });

    it('should reject an unsupported snapshot version', () => {
      const snapshot = { ...buildGraph().serialize(), version: 2 as unknown as 1 };
      expect(() => GraphRAG.deserialize(snapshot)).toThrowError('Unsupported GraphRAG snapshot version: 2');
    });

    it('should reject a snapshot whose embeddings do not match its dimension', () => {
      const snapshot = { ...buildGraph().serialize(), dimension: 4 };
      expect(() => GraphRAG.deserialize(snapshot)).toThrowError('Embedding dimension must be 4');
    });

    it('should reject a snapshot with a node missing an embedding', () => {
      const snapshot = buildGraph().serialize();
      delete snapshot.nodes[0]!.embedding;
      expect(() => GraphRAG.deserialize(snapshot)).toThrowError('Node must have an embedding');
    });

    it('rejects a snapshot containing a nonfinite embedding (#29609)', () => {
      const snapshot = buildGraph().serialize();
      snapshot.nodes[0]!.embedding![0] = -Infinity;
      expect(() => GraphRAG.deserialize(snapshot)).toThrow('Embedding must contain only finite numbers');
    });

    it('should reject duplicate snapshot node IDs instead of replacing the original node (#29689)', () => {
      const graph = new GraphRAG(2);
      graph.addNode({ id: 'a', content: 'Original', embedding: [1, 0] });
      const snapshot = graph.serialize();
      snapshot.nodes.push({ id: 'a', content: 'Replacement', embedding: [0, 1] });

      expect(() => GraphRAG.deserialize(snapshot)).toThrowError('Duplicate node id in snapshot: a');
    });

    it('should still allow updating an existing node through addNode', () => {
      const graph = new GraphRAG(2);
      graph.addNode({ id: 'a', content: 'Original', embedding: [1, 0] });
      graph.addNode({ id: 'a', content: 'Replacement', embedding: [0, 1] });

      expect(graph.getNodes()).toEqual([{ id: 'a', content: 'Replacement', embedding: [0, 1] }]);
    });

    it('should reject an edge referencing an unknown node', () => {
      const snapshot = buildGraph().serialize();
      snapshot.edges.push({ source: '0', target: 'missing', weight: 1, type: 'semantic' });
      expect(() => GraphRAG.deserialize(snapshot)).toThrowError('Edge references unknown node: missing');
    });

    it('rejects nonfinite and JSON-round-tripped NaN edge weights on restore (#29876)', () => {
      const snapshot = buildGraph().serialize();
      const originalEdgeCount = snapshot.edges.length;

      for (const weight of [NaN, Infinity, -Infinity]) {
        snapshot.edges[0]!.weight = weight;
        expect(() => GraphRAG.deserialize(snapshot)).toThrow('Edge weight must be a finite number');
      }

      snapshot.edges[0]!.weight = NaN;
      const persisted = JSON.parse(JSON.stringify(snapshot));
      expect(persisted.edges[0].weight).toBeNull();
      expect(() => GraphRAG.deserialize(persisted)).toThrow('Edge weight must be a finite number');

      snapshot.edges[0]!.weight = 0;
      const restored = GraphRAG.deserialize(snapshot);
      expect(restored.getEdges()).toHaveLength(originalEdgeCount);
      expect(restored.getEdges()[0]!.weight).toBe(0);
    });

    it('should restore a graph with no edges', () => {
      const graph = new GraphRAG(3, 0.99);
      graph.addNode({ id: '1', content: 'Node 1', embedding: [1, 2, 3] });

      const restored = GraphRAG.deserialize(graph.serialize());

      expect(restored.getNodes()).toEqual(graph.getNodes());
      expect(restored.getEdges()).toEqual([]);
    });
  });
});

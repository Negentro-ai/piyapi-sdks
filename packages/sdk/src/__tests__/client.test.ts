/**
 * AI Memory SDK Client Tests
 */

import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import {
  PiyAPIClient,
  AuthenticationError,
  ValidationError,
  NotFoundError,
  DuplicateContentError,
  RateLimitError,
  StorageLimitError,
} from '../index';

// Mock server setup
const baseUrl = 'https://api.test.piyapi.io';

const mockMemory = {
  id: 'mem_test123',
  user_id: 'user_123',
  content: 'Test memory content',
  namespace: 'default',
  tags: [],
  metadata: {},
  token_count: 10,
  embedding_cost_usd: 0.0001,
  created_at: '2024-01-15T10:00:00Z',
  updated_at: '2024-01-15T10:00:00Z',
};

const handlers = [
  // Create memory
  http.post(`${baseUrl}/api/v1/memories`, async ({ request }) => {
    const auth = request.headers.get('Authorization');
    if (!auth || !auth.startsWith('Bearer sk_')) {
      return HttpResponse.json(
        {
          error: 'AUTHENTICATION_ERROR',
          message: 'Invalid API key',
          timestamp: new Date().toISOString(),
        },
        { status: 401 }
      );
    }

    const body = (await request.json()) as { content?: string };
    if (!body.content) {
      return HttpResponse.json(
        {
          error: 'VALIDATION_ERROR',
          message: 'Content is required',
          timestamp: new Date().toISOString(),
        },
        { status: 400 }
      );
    }

    return HttpResponse.json({ memory: { ...mockMemory, content: body.content } }, { status: 201 });
  }),

  // Get memory
  http.get(`${baseUrl}/api/v1/memories/:id`, ({ params, request }) => {
    const auth = request.headers.get('Authorization');
    if (!auth || !auth.startsWith('Bearer sk_')) {
      return HttpResponse.json(
        {
          error: 'AUTHENTICATION_ERROR',
          message: 'Invalid API key',
          timestamp: new Date().toISOString(),
        },
        { status: 401 }
      );
    }

    if (params.id === 'not_found') {
      return HttpResponse.json(
        { error: 'NOT_FOUND', message: 'Memory not found', timestamp: new Date().toISOString() },
        { status: 404 }
      );
    }

    return HttpResponse.json({ memory: { ...mockMemory, id: params.id } });
  }),

  // List memories
  http.get(`${baseUrl}/api/v1/memories`, ({ request }) => {
    const auth = request.headers.get('Authorization');
    if (!auth || !auth.startsWith('Bearer sk_')) {
      return HttpResponse.json(
        {
          error: 'AUTHENTICATION_ERROR',
          message: 'Invalid API key',
          timestamp: new Date().toISOString(),
        },
        { status: 401 }
      );
    }

    return HttpResponse.json({
      memories: [mockMemory],
      pagination: {
        total: 1,
        limit: 100,
        offset: 0,
        nextCursor: null,
      },
    });
  }),

  // Update memory
  http.patch(`${baseUrl}/api/v1/memories/:id`, async ({ params, request }) => {
    const auth = request.headers.get('Authorization');
    if (!auth || !auth.startsWith('Bearer sk_')) {
      return HttpResponse.json(
        {
          error: 'AUTHENTICATION_ERROR',
          message: 'Invalid API key',
          timestamp: new Date().toISOString(),
        },
        { status: 401 }
      );
    }

    const body = (await request.json()) as { content?: string };
    return HttpResponse.json({
      memory: { ...mockMemory, id: params.id, content: body.content || mockMemory.content },
    });
  }),

  // Delete memory
  http.delete(`${baseUrl}/api/v1/memories/:id`, ({ request }) => {
    const auth = request.headers.get('Authorization');
    if (!auth || !auth.startsWith('Bearer sk_')) {
      return HttpResponse.json(
        {
          error: 'AUTHENTICATION_ERROR',
          message: 'Invalid API key',
          timestamp: new Date().toISOString(),
        },
        { status: 401 }
      );
    }

    return HttpResponse.json({ deleted: true, id: 'mem_abc123' });
  }),

  // Batch create
  http.post(`${baseUrl}/api/v1/memories/batch`, async ({ request }) => {
    const auth = request.headers.get('Authorization');
    if (!auth || !auth.startsWith('Bearer sk_')) {
      return HttpResponse.json(
        {
          error: 'AUTHENTICATION_ERROR',
          message: 'Invalid API key',
          timestamp: new Date().toISOString(),
        },
        { status: 401 }
      );
    }

    const body = (await request.json()) as { memories: Array<{ content: string }> };
    const successful = body.memories.map((m, i) => ({
      ...mockMemory,
      id: `mem_batch_${i}`,
      content: m.content,
    }));

    return HttpResponse.json(
      {
        successful,
        failed: [],
        summary: {
          total: body.memories.length,
          successful: body.memories.length,
          failed: 0,
        },
      },
      { status: 201 }
    );
  }),

  // Semantic search
  http.post(`${baseUrl}/api/v1/search/semantic`, async ({ request }) => {
    const auth = request.headers.get('Authorization');
    if (!auth || !auth.startsWith('Bearer sk_')) {
      return HttpResponse.json(
        {
          error: 'AUTHENTICATION_ERROR',
          message: 'Invalid API key',
          timestamp: new Date().toISOString(),
        },
        { status: 401 }
      );
    }

    const body = (await request.json()) as { query: string };
    return HttpResponse.json({
      results: [{ memory: mockMemory, similarity: 0.95 }],
      query: body.query,
      count: 1,
    });
  }),

  // Hybrid search
  http.post(`${baseUrl}/api/v1/search/hybrid`, async ({ request }) => {
    const auth = request.headers.get('Authorization');
    if (!auth || !auth.startsWith('Bearer sk_')) {
      return HttpResponse.json(
        {
          error: 'AUTHENTICATION_ERROR',
          message: 'Invalid API key',
          timestamp: new Date().toISOString(),
        },
        { status: 401 }
      );
    }

    const body = (await request.json()) as {
      query: string;
      semanticWeight: number;
      keywordWeight: number;
    };
    return HttpResponse.json({
      results: [
        {
          memory: mockMemory,
          semanticScore: 0.9,
          keywordScore: 0.8,
          hybridScore: 0.87,
        },
      ],
      query: body.query,
      count: 1,
      weights: {
        semantic: body.semanticWeight,
        keyword: body.keywordWeight,
      },
    });
  }),

  // Usage dashboard
  http.get(`${baseUrl}/api/v1/usage/dashboard`, ({ request }) => {
    const auth = request.headers.get('Authorization');
    if (!auth || !auth.startsWith('Bearer sk_')) {
      return HttpResponse.json(
        {
          error: 'AUTHENTICATION_ERROR',
          message: 'Invalid API key',
          timestamp: new Date().toISOString(),
        },
        { status: 401 }
      );
    }

    return HttpResponse.json({
      user: { id: 'user_123', email: 'test@example.com', plan: 'pro', status: 'active' },
      currentUsage: {
        memories: { count: 100, limit: 50000, percentage: 0.2 },
        searches: { count: 500, limit: 10000, percentage: 5 },
        storage: { usedMB: 10, limitMB: 1000, percentage: 1 },
        tokens: { used: 50000, estimatedCost: 0.05 },
      },
      costBreakdown: {
        embedding: { cost: 0.03, percentage: 60 },
        storage: { cost: 0.01, percentage: 20 },
        search: { cost: 0.01, percentage: 20 },
        total: 0.05,
      },
      projections: {
        endOfMonthMemories: 300,
        endOfMonthSearches: 1500,
        endOfMonthCost: 0.15,
        daysRemaining: 15,
        projectionBasis: 'last_7_days',
      },
      trends: [],
      overageRisk: {
        hasRisk: false,
        resource: null,
        projectedUsage: 0,
        limit: 0,
        daysUntilOverage: null,
        severity: null,
      },
      billingPeriod: {
        start: '2024-01-01T00:00:00Z',
        end: '2024-01-31T23:59:59Z',
        daysRemaining: 15,
      },
    });
  }),

  // Cost breakdown
  http.get(`${baseUrl}/api/v1/usage/cost-breakdown`, ({ request }) => {
    const auth = request.headers.get('Authorization');
    if (!auth || !auth.startsWith('Bearer sk_')) {
      return HttpResponse.json(
        {
          error: 'AUTHENTICATION_ERROR',
          message: 'Invalid API key',
          timestamp: new Date().toISOString(),
        },
        { status: 401 }
      );
    }

    return HttpResponse.json({
      embedding: { cost: 0.03, percentage: 60 },
      storage: { cost: 0.01, percentage: 20 },
      search: { cost: 0.01, percentage: 20 },
      total: 0.05,
    });
  }),

  // Usage trends
  http.get(`${baseUrl}/api/v1/usage/trends`, ({ request }) => {
    const auth = request.headers.get('Authorization');
    if (!auth || !auth.startsWith('Bearer sk_')) {
      return HttpResponse.json(
        {
          error: 'AUTHENTICATION_ERROR',
          message: 'Invalid API key',
          timestamp: new Date().toISOString(),
        },
        { status: 401 }
      );
    }

    return HttpResponse.json([
      { date: '2024-01-14', memories: 10, searches: 50, cost: 0.01 },
      { date: '2024-01-15', memories: 15, searches: 60, cost: 0.015 },
    ]);
  }),

  // Rate limit test endpoint
  http.get(`${baseUrl}/api/v1/rate-limit-test`, () => {
    return HttpResponse.json(
      {
        error: 'RATE_LIMIT_EXCEEDED',
        message: 'Rate limit exceeded',
        timestamp: new Date().toISOString(),
      },
      { status: 429, headers: { 'Retry-After': '60' } }
    );
  }),

  // Duplicate content test
  http.post(`${baseUrl}/api/v1/memories/duplicate`, () => {
    return HttpResponse.json(
      {
        error: 'DUPLICATE_CONTENT',
        message: 'Content already exists',
        details: { existingMemoryId: 'mem_existing123' },
        timestamp: new Date().toISOString(),
      },
      { status: 409 }
    );
  }),
];

const server = setupServer(...handlers);

describe('PiyAPIClient', () => {
  beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
  afterAll(() => server.close());
  afterEach(() => server.resetHandlers());

  describe('initialization', () => {
    it('should throw error if API key is not provided', () => {
      expect(() => new PiyAPIClient({ apiKey: '' })).toThrow('API key is required');
    });

    it('should create client with valid API key', () => {
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });
      expect(client).toBeInstanceOf(PiyAPIClient);
    });
  });

  describe('memories.create', () => {
    it('should create a memory', async () => {
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });
      const memory = await client.memories.create({ content: 'Test content' });

      expect(memory.id).toBe('mem_test123');
      expect(memory.content).toBe('Test content');
    });

    it('should throw AuthenticationError for invalid API key', async () => {
      const client = new PiyAPIClient({ apiKey: 'invalid_key', baseUrl });

      await expect(client.memories.create({ content: 'Test' })).rejects.toThrow(
        AuthenticationError
      );
    });

    it('should throw ValidationError for missing content', async () => {
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });

      await expect(client.memories.create({ content: '' })).rejects.toThrow(ValidationError);
    });
  });

  describe('memories.get', () => {
    it('should get a memory by ID', async () => {
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });
      const memory = await client.memories.get('mem_abc123');

      expect(memory.id).toBe('mem_abc123');
    });

    it('should throw NotFoundError for non-existent memory', async () => {
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });

      await expect(client.memories.get('not_found')).rejects.toThrow(NotFoundError);
    });
  });

  describe('memories.list', () => {
    it('should list memories with pagination', async () => {
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });
      const result = await client.memories.list({ limit: 50 });

      expect(result.memories).toHaveLength(1);
      expect(result.pagination.total).toBe(1);
    });

    it('sends session_id to list one conversation', async () => {
      let seen: string | null = null;
      server.use(
        http.get(`${baseUrl}/api/v1/memories`, ({ request }) => {
          seen = new URL(request.url).searchParams.get('session_id');
          return HttpResponse.json({ memories: [], pagination: { total: 0 } });
        })
      );
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });
      await client.memories.list({ session_id: 'chat-42' });
      expect(seen).toBe('chat-42');
    });

    it('sends the other list filters as the server reads them', async () => {
      let seen: URLSearchParams | null = null;
      server.use(
        http.get(`${baseUrl}/api/v1/memories`, ({ request }) => {
          seen = new URL(request.url).searchParams;
          return HttpResponse.json({ memories: [], pagination: { total: 0 } });
        })
      );
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });
      await client.memories.list({
        tags: ['work', 'urgent'],
        tags_match: 'any',
        q: 'espresso',
        is_pinned: false,
        latest_only: true,
        sort: 'updated_at',
        sort_order: 'asc',
        created_after: '2026-11-01',
        created_before: '2026-11-17T12:00:00Z',
        deleted: 'only',
      });
      expect(Object.fromEntries(seen!)).toEqual({
        tags: 'work,urgent',
        tags_match: 'any',
        q: 'espresso',
        is_pinned: 'false',
        latest_only: 'true',
        sort: 'updated_at',
        sort_order: 'asc',
        created_after: '2026-11-01',
        created_before: '2026-11-17T12:00:00Z',
        deleted: 'only',
      });

      await client.memories.list({ tags: [] });
      expect(seen!.has('tags')).toBe(false);
    });
  });

  describe('memories.update', () => {
    it('should update a memory', async () => {
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });
      const memory = await client.memories.update('mem_abc123', { content: 'Updated content' });

      expect(memory.content).toBe('Updated content');
    });
  });

  describe('memories.delete', () => {
    it('should delete a memory', async () => {
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });

      await expect(client.memories.delete('mem_abc123')).resolves.toBeUndefined();
    });
  });

  describe('memories.batchCreate', () => {
    it('should create multiple memories', async () => {
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });
      const result = await client.memories.batchCreate([
        { content: 'Memory 1' },
        { content: 'Memory 2' },
      ]);

      expect(result.summary.successful).toBe(2);
      expect(result.summary.failed).toBe(0);
    });
  });

  describe('search.semantic', () => {
    it('should perform semantic search', async () => {
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });
      const result = await client.search.semantic('test query');

      expect(result.count).toBe(1);
      expect(result.results[0].similarity).toBe(0.95);
    });
  });

  describe('search.hybrid', () => {
    it('should perform hybrid search', async () => {
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });
      const result = await client.search.hybrid('test query', {
        semanticWeight: 0.7,
        keywordWeight: 0.3,
      });

      expect(result.count).toBe(1);
      expect(result.results[0].hybridScore).toBe(0.87);
      expect(result.weights.semantic).toBe(0.7);
      expect(result.weights.keyword).toBe(0.3);
    });
  });

  describe('usage.getDashboard', () => {
    it('should get usage dashboard', async () => {
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });
      const dashboard = await client.usage.getDashboard();

      expect(dashboard.user.plan).toBe('pro');
      expect(dashboard.currentUsage.memories.count).toBe(100);
      expect(dashboard.costBreakdown.total).toBe(0.05);
    });
  });

  describe('usage.getCostBreakdown', () => {
    it('should get cost breakdown', async () => {
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });
      const costs = await client.usage.getCostBreakdown();

      expect(costs.total).toBe(0.05);
      expect(costs.embedding.percentage).toBe(60);
    });
  });

  describe('usage.getTrends', () => {
    it('should get usage trends', async () => {
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });
      const trends = await client.usage.getTrends(30);

      expect(trends).toHaveLength(2);
      expect(trends[0].date).toBe('2024-01-14');
    });
  });

  describe('estimateCost', () => {
    it('should recommend free tier for low usage', () => {
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });
      const result = client.estimateCost({
        memories: 500,
        dailySearches: 20,
      });

      expect(result.plan).toBe('free');
      expect(result.monthlyCost).toBe('$0');
      expect(result.overageCost).toBe('$0.00');
      expect(result.breakdown.baseCost).toBe(0);
      expect(result.breakdown.memoriesIncluded).toBe(1000);
      expect(result.breakdown.searchesIncluded).toBe(1000);
    });

    it('should recommend starter tier for light paid usage', () => {
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });
      const result = client.estimateCost({
        memories: 25000,
        dailySearches: 500,
      });

      expect(result.plan).toBe('starter');
      expect(result.monthlyCost).toBe('$18');
      expect(result.breakdown.baseCost).toBe(18);
      expect(result.breakdown.memoriesIncluded).toBe(25000);
      expect(result.breakdown.searchesIncluded).toBe(50000);
    });

    it('should recommend pro tier for medium usage', () => {
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });
      const result = client.estimateCost({
        memories: 60000,
        dailySearches: 1000,
      });

      expect(result.plan).toBe('pro');
      expect(result.monthlyCost).toBe('$58');
      expect(result.breakdown.baseCost).toBe(58);
      expect(result.breakdown.memoriesIncluded).toBe(100000);
    });

    it('should recommend team tier for higher usage', () => {
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });
      const result = client.estimateCost({
        memories: 200000,
        dailySearches: 10000,
      });

      expect(result.plan).toBe('team');
      expect(result.monthlyCost).toBe('$158');
      expect(result.breakdown.baseCost).toBe(158);
      expect(result.breakdown.memoriesIncluded).toBe(500000);
      expect(result.breakdown.searchesIncluded).toBe(-1); // unlimited searches on team
    });

    it('should recommend enterprise tier for very high usage', () => {
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });
      const result = client.estimateCost({
        memories: 1000000,
        dailySearches: 50000,
      });

      expect(result.plan).toBe('enterprise');
      expect(result.monthlyCost).toBe('Custom');
      expect(result.breakdown.memoriesIncluded).toBe(-1); // Infinity represented as -1
      expect(result.breakdown.searchesIncluded).toBe(-1);
    });

    it('should recommend a plan that covers the usage, with no overage (no plan bills overage)', () => {
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });
      const result = client.estimateCost({
        memories: 110000, // 10000 over pro's 100000: the next plan up, not pro with overage
        dailySearches: 1000,
      });

      expect(result.plan).toBe('team');
      expect(result.breakdown.estimatedOverageMemories).toBe(0);
      expect(result.breakdown.estimatedOverageSearches).toBe(0);
      expect(result.overageCost).toBe('$0.00');
    });

    it('should throw error for negative memory count', () => {
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });

      expect(() =>
        client.estimateCost({
          memories: -100,
          dailySearches: 50,
        })
      ).toThrow('Usage parameters must be non-negative');
    });

    it('should throw error for negative daily searches', () => {
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });

      expect(() =>
        client.estimateCost({
          memories: 100,
          dailySearches: -50,
        })
      ).toThrow('Usage parameters must be non-negative');
    });

    it('should use default average memory size when not provided', () => {
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });
      const result = client.estimateCost({
        memories: 500,
        dailySearches: 20,
      });

      // Should work without averageMemorySize
      expect(result.plan).toBe('free');
    });

    it('should accept custom average memory size', () => {
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });
      const result = client.estimateCost({
        memories: 500,
        dailySearches: 20,
        averageMemorySize: 2000,
      });

      // Should work with custom averageMemorySize
      expect(result.plan).toBe('free');
    });

    it('should return valid cost format strings', () => {
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });

      // Test free tier
      const freeResult = client.estimateCost({ memories: 100, dailySearches: 10 });
      expect(freeResult.monthlyCost).toMatch(/^\$\d+$/);
      expect(freeResult.overageCost).toMatch(/^\$\d+\.\d{2}$/);

      // Test enterprise tier
      const enterpriseResult = client.estimateCost({ memories: 2000000, dailySearches: 100000 });
      expect(enterpriseResult.monthlyCost).toBe('Custom');
      expect(enterpriseResult.overageCost).toMatch(/^\$\d+\.\d{2}$/);
    });

    it('should handle zero usage', () => {
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });
      const result = client.estimateCost({
        memories: 0,
        dailySearches: 0,
      });

      expect(result.plan).toBe('free');
      expect(result.monthlyCost).toBe('$0');
      expect(result.breakdown.estimatedOverageMemories).toBe(0);
      expect(result.breakdown.estimatedOverageSearches).toBe(0);
    });

    it('should handle edge case at plan boundaries', () => {
      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });

      // Exactly at free tier limit
      const atFreeLimit = client.estimateCost({
        memories: 1000,
        dailySearches: 33, // 33 * 30 = 990 < 1000
      });
      expect(atFreeLimit.plan).toBe('free');

      // Just over free tier limit
      const overFreeLimit = client.estimateCost({
        memories: 1001,
        dailySearches: 33,
      });
      expect(overFreeLimit.plan).toBe('starter');
    });
  });

  describe('error handling', () => {
    it('should handle rate limit errors', async () => {
      server.use(
        http.get(`${baseUrl}/api/v1/memories`, () => {
          return HttpResponse.json(
            {
              error: 'RATE_LIMIT_EXCEEDED',
              message: 'Rate limit exceeded',
              timestamp: new Date().toISOString(),
            },
            { status: 429, headers: { 'Retry-After': '60' } }
          );
        })
      );

      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl, maxRetries: 0 });

      try {
        await client.memories.list();
        expect.fail('Should have thrown RateLimitError');
      } catch (error) {
        expect(error).toBeInstanceOf(RateLimitError);
        expect((error as RateLimitError).retryAfter).toBe(60);
      }
    });

    it('should handle duplicate content errors', async () => {
      server.use(
        http.post(`${baseUrl}/api/v1/memories`, () => {
          return HttpResponse.json(
            {
              error: 'DUPLICATE_CONTENT',
              message: 'Content already exists',
              details: { existingMemoryId: 'mem_existing123' },
              timestamp: new Date().toISOString(),
            },
            { status: 409 }
          );
        })
      );

      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });

      try {
        await client.memories.create({ content: 'Duplicate content' });
        expect.fail('Should have thrown DuplicateContentError');
      } catch (error) {
        expect(error).toBeInstanceOf(DuplicateContentError);
        expect((error as DuplicateContentError).existingMemoryId).toBe('mem_existing123');
      }
    });

    it('should include actionable information in rate limit errors', async () => {
      server.use(
        http.get(`${baseUrl}/api/v1/memories`, () => {
          return HttpResponse.json(
            {
              error: 'RATE_LIMIT_EXCEEDED',
              message: 'Rate limit exceeded',
              details: {
                retryAfter: 30,
                currentPlan: 'pro',
                used: 100,
                limit: 100,
                suggestions: ['Wait before retrying', 'Upgrade your plan'],
                upgradeUrl: 'https://app.piyapi.io/billing/upgrade',
              },
              timestamp: new Date().toISOString(),
            },
            { status: 429, headers: { 'Retry-After': '30' } }
          );
        })
      );

      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl, maxRetries: 0 });

      try {
        await client.memories.list();
        expect.fail('Should have thrown RateLimitError');
      } catch (error) {
        expect(error).toBeInstanceOf(RateLimitError);
        const rateLimitError = error as RateLimitError;

        // Verify actionable fields
        expect(rateLimitError.currentPlan).toBe('pro');
        expect(rateLimitError.usage.used).toBe(100);
        expect(rateLimitError.usage.limit).toBe(100);
        expect(rateLimitError.suggestions).toContain('Wait before retrying');
        expect(rateLimitError.suggestions).toContain('Upgrade your plan');
        expect(rateLimitError.upgradeUrl).toBe('https://app.piyapi.io/billing/upgrade');
        expect(rateLimitError.retryAfter).toBe(30);
      }
    });

    it('should include default suggestions in rate limit errors when not provided', async () => {
      server.use(
        http.get(`${baseUrl}/api/v1/memories`, () => {
          return HttpResponse.json(
            {
              error: 'RATE_LIMIT_EXCEEDED',
              message: 'Rate limit exceeded',
              details: { retryAfter: 60 },
              timestamp: new Date().toISOString(),
            },
            { status: 429, headers: { 'Retry-After': '60' } }
          );
        })
      );

      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl, maxRetries: 0 });

      try {
        await client.memories.list();
        expect.fail('Should have thrown RateLimitError');
      } catch (error) {
        expect(error).toBeInstanceOf(RateLimitError);
        const rateLimitError = error as RateLimitError;

        // Verify default suggestions are provided
        expect(rateLimitError.suggestions.length).toBeGreaterThan(0);
        // The PiyAPI dashboard when the server sends none (was the unrelated app.aimemory.io).
        expect(rateLimitError.upgradeUrl).toBe('https://app.piyapi.cloud/billing/upgrade');
      }
    });

    it('should include actionable information in storage limit errors', async () => {
      server.use(
        http.post(`${baseUrl}/api/v1/memories`, () => {
          return HttpResponse.json(
            {
              error: 'STORAGE_LIMIT_EXCEEDED',
              message: 'Storage limit exceeded',
              details: {
                currentPlan: 'free',
                used: 1000,
                limit: 1000,
                suggestions: ['Delete old memories', 'Upgrade to Pro'],
                upgradeUrl: 'https://app.piyapi.io/billing/upgrade',
              },
              timestamp: new Date().toISOString(),
            },
            { status: 403 }
          );
        })
      );

      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });

      try {
        await client.memories.create({ content: 'New memory' });
        expect.fail('Should have thrown StorageLimitError');
      } catch (error) {
        expect(error).toBeInstanceOf(StorageLimitError);
        const storageLimitError = error as StorageLimitError;

        // Verify actionable fields
        expect(storageLimitError.currentPlan).toBe('free');
        expect(storageLimitError.usage.used).toBe(1000);
        expect(storageLimitError.usage.limit).toBe(1000);
        expect(storageLimitError.suggestions).toContain('Delete old memories');
        expect(storageLimitError.suggestions).toContain('Upgrade to Pro');
        expect(storageLimitError.upgradeUrl).toBe('https://app.piyapi.io/billing/upgrade');
      }
    });

    it('should include default suggestions in storage limit errors when not provided', async () => {
      server.use(
        http.post(`${baseUrl}/api/v1/memories`, () => {
          return HttpResponse.json(
            {
              error: 'STORAGE_LIMIT_EXCEEDED',
              message: 'Storage limit exceeded',
              timestamp: new Date().toISOString(),
            },
            { status: 403 }
          );
        })
      );

      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl });

      try {
        await client.memories.create({ content: 'New memory' });
        expect.fail('Should have thrown StorageLimitError');
      } catch (error) {
        expect(error).toBeInstanceOf(StorageLimitError);
        const storageLimitError = error as StorageLimitError;

        // Verify default suggestions are provided
        expect(storageLimitError.suggestions.length).toBeGreaterThan(0);
        // The PiyAPI dashboard when the server sends none (was the unrelated app.aimemory.io).
        expect(storageLimitError.upgradeUrl).toBe('https://app.piyapi.cloud/billing/upgrade');
      }
    });

    it('should serialize rate limit error to JSON with actionable fields', async () => {
      server.use(
        http.get(`${baseUrl}/api/v1/memories`, () => {
          return HttpResponse.json(
            {
              error: 'RATE_LIMIT_EXCEEDED',
              message: 'Rate limit exceeded',
              details: {
                retryAfter: 45,
                currentPlan: 'team',
                used: 500,
                limit: 500,
              },
              timestamp: new Date().toISOString(),
            },
            { status: 429, headers: { 'Retry-After': '45' } }
          );
        })
      );

      const client = new PiyAPIClient({ apiKey: 'sk_test_123', baseUrl, maxRetries: 0 });

      try {
        await client.memories.list();
        expect.fail('Should have thrown RateLimitError');
      } catch (error) {
        expect(error).toBeInstanceOf(RateLimitError);
        const rateLimitError = error as RateLimitError;

        // Verify toJSON includes actionable fields
        const json = rateLimitError.toJSON();
        expect(json.currentPlan).toBe('team');
        expect(json.usage).toEqual({ used: 500, limit: 500 });
        expect(json.retryAfter).toBe(45);
        expect(json.suggestions).toBeDefined();
        expect(json.upgradeUrl).toBeDefined();
      }
    });
  });
});

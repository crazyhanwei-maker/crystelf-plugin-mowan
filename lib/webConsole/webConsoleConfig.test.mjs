import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPaginator } from './webConsoleConfig.js';

test('paginator normalizes non-numeric page inputs instead of returning NaN', () => {
  const paginator = createPaginator({ getMaxPageSize: () => 100 });
  assert.deepEqual(paginator.paginateItems([1, 2, 3], 'abc', 'abc'), {
    page: 1,
    pageSize: 20,
    total: 3,
    totalPages: 1,
    items: [1, 2, 3],
  });
  assert.deepEqual(paginator.paginateItems([1, 2, 3], '2', '2'), {
    page: 2,
    pageSize: 2,
    total: 3,
    totalPages: 2,
    items: [3],
  });
});

test('paginator clamps page size to the configured maximum and floors fractions', () => {
  const paginator = createPaginator({ getMaxPageSize: () => 2 });
  assert.deepEqual(paginator.paginateItems([1, 2, 3, 4], '1.9', '10.7'), {
    page: 1,
    pageSize: 2,
    total: 4,
    totalPages: 2,
    items: [1, 2],
  });
});

test('paginator falls back when the max page size is invalid', () => {
  const paginator = createPaginator({ getMaxPageSize: () => 'invalid' });
  const result = paginator.paginateItems([1, 2], '1', '500');
  assert.equal(result.pageSize, 100);
  assert.equal(result.page, 1);
});

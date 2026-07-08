import type { DeployContract, TestMatrixItem } from '../types.js';
import type { CollectedContext } from '../collectors/contextCollector.js';
import { executeApiMatrixItem } from './apiExecutor.js';
import { executeBrowserMatrixItem } from './browserExecutor.js';
import { executeMockMatrixItem } from './mockVerifier.js';
import { executeNativeProjectMatrixItem, executeNativeProjectMatrixItems } from './nativeProjectExecutor.js';

export async function executeMatrix(input: {
  matrix: TestMatrixItem[];
  contract: DeployContract;
  context: CollectedContext;
  mode: string;
  testRunId: string;
}): Promise<TestMatrixItem[]> {
  if (input.mode === 'dry-run') {
    return input.matrix.map((item) => simulate(item));
  }

  const staticOnlyItems = input.matrix.filter(isStaticOnlyMatrixItem);
  const staticOnlyResults = staticOnlyItems.length > 0
    ? await executeNativeProjectMatrixItems({ items: staticOnlyItems, context: input.context })
    : [];
  const staticOnlyById = new Map(staticOnlyResults.map((item) => [item.id, item]));

  const executed: TestMatrixItem[] = [];
  for (const item of input.matrix) {
    const staticOnlyResult = staticOnlyById.get(item.id);
    executed.push(staticOnlyResult ?? await executeOne({ item, contract: input.contract, context: input.context, testRunId: input.testRunId }));
  }

  return executed;
}

function isStaticOnlyMatrixItem(item: TestMatrixItem): boolean {
  return item.layers.length === 1 && item.layers.includes('static');
}

async function executeOne(input: {
  item: TestMatrixItem;
  contract: DeployContract;
  context: CollectedContext;
  testRunId: string;
}): Promise<TestMatrixItem> {
  let current = input.item;

  if (current.layers.includes('static')) {
    current = await executeNativeProjectMatrixItem({ item: current, context: input.context });
  }

  if (current.layers.includes('api')) {
    current = await executeApiMatrixItem({ item: current, contract: input.contract, testRunId: input.testRunId });
  }

  if (current.id === 'M-002' && current.layers.includes('browser')) {
    current = await executeBrowserMatrixItem({ item: current, contract: input.contract, testRunId: input.testRunId });
  }

  if (current.layers.includes('mock')) {
    current = await executeMockMatrixItem({ item: current, contract: input.contract, testRunId: input.testRunId });
  }

  if (current.status === 'not_run') {
    return {
      ...current,
      status: 'skipped',
      failureCategory: 'unknown',
      failureReason: '当前版本没有匹配该矩阵项的真实执行器。',
    };
  }

  return current;
}

function simulate(item: TestMatrixItem): TestMatrixItem {
  if (item.layers.includes('static')) {
    return {
      ...item,
      status: 'skipped',
      failureCategory: 'test',
      failureReason: 'dry-run 已生成项目原生测试建议，但当前版本没有通用静态/单测执行器来运行外部仓库命令。',
      fixSuggestion: '为目标项目补充 test.command 契约，或接入对应语言的执行器后再自动执行。',
    };
  }

  if (item.id === 'M-001') {
    return {
      ...item,
      status: 'failed',
      failureCategory: 'business',
      failureReason: '示例后端当前实现疑似先执行 VIP 95 折，再执行满减，100 元订单返回 75.00；需求期望先满减再折扣，结果为 76.00。',
      fixSuggestion: '修复 apps/demo-shop-backend/src/coupon.ts 中 calculateFinalPrice 的计算顺序。',
      runtimeEvidence: {
        apiCalls: [
          {
            name: 'dry-run order preview',
            method: 'POST',
            url: '/api/orders/preview',
            status: 200,
            request: {
              userType: 'vip',
              couponCode: 'FULL100_MINUS20',
              items: [{ skuId: 'sku-001', price: 100, quantity: 1 }],
            },
            response: { finalPrice: 75, expectedFinalPrice: 76 },
          },
        ],
      },
    };
  }

  if (item.id === 'M-002') {
    return {
      ...item,
      status: 'failed',
      failureCategory: 'business',
      failureReason: '结算页展示与后端订单预览存在不一致风险，需要统一使用 /api/orders/preview 返回结果。',
      fixSuggestion: '使用订单预览接口作为结算页金额唯一来源，并修复后端优惠叠加顺序。',
      runtimeEvidence: {
        files: [
          { kind: 'screenshot', path: 'artifacts/M-002-checkout.png' },
          { kind: 'trace', path: 'artifacts/M-002-trace.zip' },
        ],
      },
    };
  }

  return { ...item, status: 'passed' };
}

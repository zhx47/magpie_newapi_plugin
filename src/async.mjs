/** 按并发上限处理列表；取消后不再启动下一项，结果按输入顺序返回。 */
export async function mapLimited(items, limit, operation, signal) {
  const results = new Array(items.length);
  let at = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (at < items.length && !signal?.aborted) {
      const index = at++;
      results[index] = await operation(items[index], index);
    }
  }));
  return results;
}

/** 为一组步骤共用时间预算。run 接收函数，预算耗尽后不会启动请求。 */
export async function withBudget(budgetMs, operation, outer) {
  const controller = new AbortController();
  const signal = outer ? AbortSignal.any([outer, controller.signal]) : controller.signal;
  const deadline = Date.now() + Math.max(0, budgetMs);
  const timer = setTimeout(() => controller.abort(), Math.max(0, budgetMs));
  let onAbort;
  const stopped = new Promise((resolve) => {
    onAbort = () => resolve(null);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await operation({
      signal,
      run: (make) => {
        if (Date.now() >= deadline) controller.abort();
        return signal.aborted ? Promise.resolve(null) : Promise.race([Promise.resolve().then(() => make(signal)), stopped]);
      },
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

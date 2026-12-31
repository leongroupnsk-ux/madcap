/**
 * PostgreSQL прервал одну из двух транзакций, ждавших друг друга: она откатилась целиком, и её можно повторить. Так же
 * и с транзакцией, которая не началась: все соединения с базой были заняты
 */
const isDeadlock = (e: unknown) => {
  const { code, message, meta } = (e ?? {}) as { code?: string; message?: string; meta?: { code?: string } };
  return code === 'P2034' || meta?.code === '40P01' || /40P01|deadlock detected|Unable to start a transaction/.test(message ?? '');
};

export async function retryDeadlock<T>(run: () => Promise<T>, tries = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await run();
    } catch (e) {
      if (i >= tries || !isDeadlock(e)) throw e;
      await new Promise((r) => setTimeout(r, 20 * i + Math.random() * 50));
    }
  }
}

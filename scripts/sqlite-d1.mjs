export function sqliteD1(sqlite) {
  const execute = Symbol('execute statement in a transaction');
  return {
    prepare(sql) {
      const query = sqlite.prepare(sql);
      return {
        bind(...values) {
          return {
            async first() { return query.get(...values) ?? null; },
            async all() { return { results: query.all(...values) }; },
            async run() { return query.run(...values); },
            [execute]: () => query.run(...values),
          };
        },
      };
    },
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        const result = statements.map((statement) => statement[execute]());
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

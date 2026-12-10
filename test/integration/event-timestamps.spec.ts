import { isIsoTimestamp } from '../../apps/api/src/common/decorators/validation.decorators';
import { createIntegrationContext, type IntegrationContext } from '../support/integration';

/** Все смещения часового пояса, которые пропускает валидация: Z и от −15:59 до +15:59. */
function acceptedOffsets(): string[] {
  const offsets = ['Z'];
  for (const sign of ['+', '-']) {
    for (let hours = 0; hours <= 15; hours += 1) {
      for (let minutes = 0; minutes <= 59; minutes += 1) {
        offsets.push(`${sign}${pad(hours)}:${pad(minutes)}`);
      }
    }
  }
  return offsets;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * Граница валидации времени совпадает с границей timestamptz: всё, что пропускает валидация,
 * PostgreSQL сохраняет, а значение, которое база не примет, отклоняет уже валидация —
 * с кодом VALIDATION_FAILED, а не DATABASE_CONSTRAINT_VIOLATION.
 */
describe('Event timestamps and PostgreSQL timestamptz', () => {
  let ctx: IntegrationContext;

  beforeAll(async () => {
    ctx = await createIntegrationContext();
  });

  afterAll(async () => {
    await ctx.close();
  });

  async function postgresAccepts(value: string): Promise<boolean> {
    try {
      await ctx.prisma.$queryRaw`SELECT ${value}::timestamptz`;
      return true;
    } catch {
      return false;
    }
  }

  it('stores every time zone offset the validation accepts', async () => {
    const values = acceptedOffsets().map((offset) => `2026-12-10T10:00:00${offset}`);
    expect(values.filter((value) => !isIsoTimestamp(value))).toEqual([]);

    // Одним запросом: значение, которое PostgreSQL не примет, уронит весь запрос.
    const rows = await ctx.prisma.$queryRaw<Array<{ stored: number }>>`
      SELECT count(value::timestamptz)::int AS stored FROM unnest(${values}::text[]) AS v(value)
    `;
    expect(rows).toEqual([{ stored: values.length }]);
  });

  // Строгая проверка ISO 8601 (validator.js) не пропускает годы до 0100.
  it.each(['0100-01-01T00:00:00Z', '9999-12-31T23:59:59.999999999Z'])(
    'accepts the edge date %s in validation and in PostgreSQL',
    async (value) => {
      expect(isIsoTimestamp(value)).toBe(true);
      await expect(postgresAccepts(value)).resolves.toBe(true);
    },
  );

  it.each([
    '2026-12-10T10:00:00+16:00',
    '2026-12-10T10:00:00-16:00',
    '2026-12-10T10:00:00+23:59',
    '0000-01-01T00:00:00Z',
  ])('rejects %s in validation, as PostgreSQL would not store it', async (value) => {
    expect(isIsoTimestamp(value)).toBe(false);
    await expect(postgresAccepts(value)).resolves.toBe(false);
  });
});

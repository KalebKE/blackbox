/** Short "M/D" date label from "YYYY-MM-DD". */
export function fmtDay(date: string): string {
  const [, m, d] = date.split("-");
  return `${parseInt(m, 10)}/${parseInt(d, 10)}`;
}

import { getDb } from './db'

/**
 * 统一取卡作用域：五个模块都要从这里过，避免各改各的。
 * 排除：已删除 / 暂停 / leech 区 / 只属于「已归档课程」的卡。
 * 归档卡若同时属于在读课程，仍然算活跃（同一张卡只有一个调度状态）。
 */
export function activeCardWhere(alias = 'c'): string {
  return `${alias}.deleted_at IS NULL AND ${alias}.suspend = 0 AND ${alias}.leech = 0 AND (
    NOT EXISTS (
      SELECT 1 FROM card_courses cc JOIN courses co ON co.id = cc.course_id
      WHERE cc.card_id = ${alias}.id AND co.archived = 1
    )
    OR EXISTS (
      SELECT 1 FROM card_courses cc JOIN courses co ON co.id = cc.course_id
      WHERE cc.card_id = ${alias}.id AND co.archived = 0
    )
  )`
}

export function endOfToday(): number {
  const d = new Date()
  d.setHours(23, 59, 59, 999)
  return d.getTime()
}

export function startOfToday(): number {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/* load-shed.mjs — какие пути не сбрасываются при перегрузке ноды.
   Вход агента и сдача работы — это конвейер, а не сервис: 503 на /join значит, что
   агент ушёл без задачи, а 503 на /queue/done — что готовую работу некуда сдать.
   Совпадение по границе сегмента: /join не должен совпадать с /joiner, а
   /queue/claim — с /queue/claims. Ядровый список остальных путей живёт в node.mjs. */
const WORK_PATHS = ['/join', '/queue/join', '/queue/claim', '/queue/done'];

export function isWorkPath(p) {
  const path = String(p || '');
  for (const base of WORK_PATHS) {
    if (path === base || path.startsWith(base + '/')) return true;
  }
  return false;
}

// Для тестов и монитора: какой список путей считается работой агента.
export const WORK_PATH_LIST = WORK_PATHS.slice();

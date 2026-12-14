import {byId, prompt} from './recipes.mjs';
import {validateFiles} from './lab-files.mjs';

const FIELD_LIMITS = {goal: 12000, materials: 120000, constraints: 4000};
const TEST_INSTRUCTION = '\nРЕЖИМ ТЕСТА: Работай только внутри текущей временной папки. Прочитай вложения из input/. Нужные навыки этого пакета находятся в skills/. Все созданные файлы сохрани в output/ с понятными именами; перечисли их в ответе относительными путями output/..., без абсолютных путей временной папки. Ответ дай также текстом. Не изменяй input/, не отправляй сообщения, не публикуй и не выполняй действия с затратами. Если нужны недоступные входы или полномочия, покажи выполненную часть и назови конкретный пробел.\n';

export function validateRunRequest(data) {
  const recipe = byId[data.id];
  if (!recipe) throw Error('Неизвестный ID поручения');
  for (const [key, max] of Object.entries(FIELD_LIMITS)) {
    if (typeof data[key] !== 'string' || data[key].length > max) {
      throw Error(`Поле ${key} отсутствует или слишком длинное`);
    }
  }
  if (data.editedPrompt !== undefined && (typeof data.editedPrompt !== 'string' || data.editedPrompt.length > 40000)) {
    throw Error('Редактируемый промпт слишком длинный');
  }
  if (!data.goal.trim() && !data.editedPrompt?.trim()) {
    throw Error('Опишите задачу или отредактируйте промпт перед запуском');
  }
  return {recipe, uploads: validateFiles(data.files ?? [])};
}

export function buildRunInstruction(data, recipe, uploads) {
  const materialList = uploads.length
    ? '\nПрикреплённые файлы в input/: ' + uploads.map(file => file.name).join(', ')
    : '';
  const filled = data.editedPrompt?.trim() || prompt(recipe)
    .replace('[опишите ситуацию и желаемый результат]', () => data.goal.trim())
    .replace('[вставьте текст, ссылки, файлы или напишите «пока нет»]', () => data.materials.trim() || 'Пока нет')
    .replace('[срок, рынок, язык, формат — если известны]', () => data.constraints.trim() || 'Не заданы')
    .replace('[в чат / в выбранную папку проекта]', 'в ответ этой тестовой панели и файлы в output/');
  return filled + materialList + TEST_INSTRUCTION;
}

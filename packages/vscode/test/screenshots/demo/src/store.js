// In-memory to-do store. Ids are never reused.

export function createStore() {
  const todos = new Map();
  let nextId = 1;

  return {
    list() {
      return [...todos.values()];
    },
    get(id) {
      return todos.get(id) ?? null;
    },
    add(title) {
      const todo = { id: nextId++, title, done: false, createdAt: new Date().toISOString() };
      todos.set(todo.id, todo);
      return todo;
    },
    update(id, changes) {
      const todo = todos.get(id);
      if (!todo) return null;
      Object.assign(todo, changes);
      return todo;
    },
    remove(id) {
      return todos.delete(id);
    },
  };
}

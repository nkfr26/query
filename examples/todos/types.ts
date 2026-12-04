export interface Todo {
  id: number;
  title: string;
  done: boolean;
}

export interface Label {
  id: number;
  name: string;
}

export interface Project {
  id: number;
  name: string;
}

export interface ProjectPage {
  data: Project[];
  nextCursor?: number;
}

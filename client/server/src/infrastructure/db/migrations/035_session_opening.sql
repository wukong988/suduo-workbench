-- 会话的开场说明里带了哪些项目知识（需求「项目记忆、知识库与工作方式」4.5，KV1）：建线程或重建线程那一刻的清单（JSON：
-- 知识库段里列的文档路径、记忆索引里列的名字），只存本机。没有记录 = 不知道（这个功能之前建的会话）。
ALTER TABLE sessions ADD COLUMN opening_summary TEXT;

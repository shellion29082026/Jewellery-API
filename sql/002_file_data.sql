-- Content of uploads on hosts without a lasting disk. Unused when FILES_IN is not 'database'.
CREATE TABLE file_data (id uuid PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE, data bytea NOT NULL);

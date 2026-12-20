"""Make an SQL migration that imports data exported from the claude.ai prototype.
Usage: python3 seed_from_artifact.py out.sql col=file ... (files from db_list, one JSON object per line)."""
import sys, json
out = sys.argv[1]
lines = ["-- Перенесення даних із прототипу на claude.ai. Повторний запуск нічого не дублює."]
for arg in sys.argv[2:]:
    col, path = arg.split('=', 1)
    assert col in ('clients', 'products', 'orders', 'production', 'shipments')
    for line in open(path, encoding='utf-8'):
        i = line.find('{')
        if i < 0:
            continue
        d = json.loads(line[i:]).get('data')
        if not isinstance(d, dict) or not d.get('id'):
            continue
        if col == 'shipments':
            d['photo'] = ''  # фото прототипу лишаються на claude.ai
        js = json.dumps(d, ensure_ascii=False).replace("'", "''")
        rid = str(d['id']).replace("'", "''")
        lines.append(f"insert into {col} (id, data) values ('{rid}', '{js}'::jsonb) on conflict (id) do nothing;")
open(out, 'w', encoding='utf-8').write('\n'.join(lines) + '\n')
print(len(lines) - 1, 'rows')

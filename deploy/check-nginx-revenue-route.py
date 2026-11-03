#!/usr/bin/python3
"""Validate only a staged nginx configuration; never change the live config."""
from pathlib import Path
import tempfile
import subprocess
live = Path('/etc/nginx/sites-available/avans-domain').read_text()
candidate = Path('/tmp/revenue-new-nginx.conf').read_text()
addition = ''' location = /revenue-bot/api/telegram-settings {
  proxy_pass http://127.0.0.1:4187/api/telegram-settings;
  proxy_http_version 1.1;
  proxy_set_header Host $host;
  proxy_read_timeout 90s;
  client_max_body_size 64k;
 }
'''
assert candidate.count(addition) == 1 and candidate.replace(addition, '') == live
with tempfile.TemporaryDirectory(prefix='revenue-nginx-check-') as work:
    staging = Path(work)
    sites = staging / 'sites'
    sites.mkdir()
    for site in Path('/etc/nginx/sites-enabled').iterdir():
        if site.name == 'avans-domain':
            (sites / site.name).write_text(candidate)
        else:
            (sites / site.name).symlink_to(site.resolve())
    main = Path('/etc/nginx/nginx.conf').read_text()
    assert main.count('include /etc/nginx/sites-enabled/*;') == 1
    (staging / 'nginx.conf').write_text(main.replace('include /etc/nginx/sites-enabled/*;', f'include {sites}/*;'))
    subprocess.run(['nginx', '-t', '-c', str(staging / 'nginx.conf')], check=True)
print('PASS: only one new exact route; every pre-existing route unchanged; candidate nginx syntax valid')

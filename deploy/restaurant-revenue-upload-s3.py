#!/usr/bin/python3
"""Upload encrypted bot backups and verify a complete read-back; no secret output."""
import hashlib
import json
from pathlib import Path
import re
import sys
import boto3
from botocore.config import Config

values = dict(line.strip().split('=', 1) for line in Path('/etc/avans-recovery-s3.env').read_text().splitlines()
              if line.strip() and not line.lstrip().startswith('#'))
source = Path(sys.argv[1]).resolve()
match = re.fullmatch(r'restaurant-revenue-(\d{4})(\d{2})(\d{2})T\d{6}Z\.tar\.age', source.name)
if not match or source.parent != Path('/srv/restaurant-revenue-backups'):
    raise ValueError('Unexpected archive path')
with source.open('rb') as handle:
    if handle.read(22) != b'age-encryption.org/v1\n':
        raise ValueError('Not an encrypted age archive')
if values['S3_ENDPOINT'] != 'https://s3.ru-1.storage.selcloud.ru' or values['S3_BUCKET'] != 'avans':
    raise ValueError('Unexpected S3 destination')
client = boto3.client('s3', endpoint_url=values['S3_ENDPOINT'], region_name=values['S3_REGION'],
    aws_access_key_id=values['S3_ACCESS_KEY_ID'], aws_secret_access_key=values['S3_SECRET_ACCESS_KEY'],
    config=Config(signature_version='s3v4', s3={'addressing_style': 'path'}))
key = 'restaurant-revenue-backups/' + '/'.join(match.groups()) + '/' + source.name
digest = hashlib.sha256(source.read_bytes()).hexdigest()
with source.open('rb') as handle:
    client.put_object(Bucket=values['S3_BUCKET'], Key=key, Body=handle,
        ContentType='application/octet-stream', Metadata={'sha256': digest})
download = client.get_object(Bucket=values['S3_BUCKET'], Key=key)
readback = hashlib.sha256()
for chunk in download['Body'].iter_chunks(chunk_size=1024 * 1024):
    readback.update(chunk)
download['Body'].close()
if readback.hexdigest() != digest:
    raise ValueError('S3 full read-back mismatch')
status = dict(key=key, sha256=digest, bytes=source.stat().st_size, full_readback_verified=True)
Path('/srv/restaurant-revenue-backups/last-success.json').write_text(json.dumps(status) + '\n')
print(json.dumps(status))

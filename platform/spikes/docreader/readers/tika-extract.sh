#!/bin/sh
# X05 spike: runs in a curl container on the internal network next to Tika; plain text of every file of /in.
set -eu
printf '{' > /out/timings.json; first=1
for f in /in/*; do
  n=$(basename "$f"); stem="${n%.*}"
  w=$(curl -s -o "/out/$stem.md" -w '%{http_code} %{time_total}' -T "$f" -H 'Accept: text/plain' http://tika:9998/tika)
  [ $first = 1 ] || printf ',' >> /out/timings.json; first=0
  chars=$(wc -m < "/out/$stem.md")
  printf '"%s":{"seconds":%s,"chars":%s,"http":%s}' "$n" "${w#* }" "$chars" "${w% *}" >> /out/timings.json
done
printf '}\n' >> /out/timings.json

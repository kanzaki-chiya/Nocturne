release_draft_state() {
  local releases draft
  releases=$(gh api --paginate "repos/$GITHUB_REPOSITORY/releases?per_page=100" \
    --jq '.[] | [.tag_name, .draft] | @tsv') || return
  draft=$(awk -F '\t' -v tag="$GITHUB_REF_NAME" '$1 == tag { print $2 }' <<< "$releases") || return
  case "$draft" in
    ""|true) printf '%s\n' "$draft" ;;
    *)
      printf '::error::Release %s 已正式发布，或同标签存在多个 Release\n' "$GITHUB_REF_NAME" >&2
      return 1
      ;;
  esac
}

require_draft_release() {
  local draft
  draft=$(gh release view "$GITHUB_REF_NAME" --json isDraft --jq '.isDraft') || return
  if [[ "$draft" != true ]]; then
    printf '::error::Release %s 已正式发布\n' "$GITHUB_REF_NAME" >&2
    return 1
  fi
}

update_draft_notes() {
  local start=$'\n<!-- nocturne-release-results:start -->\n'
  local end=$'\n<!-- nocturne-release-results:end -->'
  local notes before results='' after=$'\n' entry prefix
  require_draft_release || return
  # 用尾字符保护正文末尾的换行，避免 Bash 命令替换将其剥掉。
  notes=$(gh release view "$GITHUB_REF_NAME" --json body --jq '(.body // "") + "."') || return
  notes=${notes%.}
  before=$notes
  if [[ "$notes" == *"$start"*"$end"* ]]; then
    before=${notes%%"$start"*}
    results=${notes#*"$start"}
    after=${results#*"$end"}
    results=${results%%"$end"*}
  elif [[ -n "$before" && "$before" != *$'\n' ]]; then
    before+=$'\n'
  fi
  for entry in "$@"; do
    prefix="${entry%%：*}："
    results=$(printf '%s' "$results" | awk -v prefix="$prefix" -v entry="$entry" '
      index($0, prefix) == 1 { if (!found++) print entry; next }
      { print }
      END { if (!found) print entry }
    ') || return
  done
  printf '%s%s%s%s%s' "$before" "$start" "$results" "$end" "$after" \
    > "$RUNNER_TEMP/release-notes.md" || return
  require_draft_release || return
  gh release edit "$GITHUB_REF_NAME" --notes-file "$RUNNER_TEMP/release-notes.md"
}

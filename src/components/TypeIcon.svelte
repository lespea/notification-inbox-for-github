<script lang="ts">
  import Alert from '~icons/octicon/alert-16';
  import Bell from '~icons/octicon/bell-16';
  import Discussion from '~icons/octicon/comment-discussion-16';
  import DiscussionClosed from '~icons/octicon/discussion-closed-16';
  import Commit from '~icons/octicon/git-commit-16';
  import Merge from '~icons/octicon/git-merge-16';
  import Pr from '~icons/octicon/git-pull-request-16';
  import PrClosed from '~icons/octicon/git-pull-request-closed-16';
  import PrDraft from '~icons/octicon/git-pull-request-draft-16';
  import IssueClosed from '~icons/octicon/issue-closed-16';
  import Issue from '~icons/octicon/issue-opened-16';
  import Shield from '~icons/octicon/shield-16';
  import Skip from '~icons/octicon/skip-16';
  import Tag from '~icons/octicon/tag-16';
  import Workflow from '~icons/octicon/workflow-16';
  import { typeLabel } from '../lib/format';
  import type { SubjectState } from '../lib/types';

  let { type, state }: { type: string; state?: SubjectState } = $props();

  const Icon = $derived.by(() => {
    switch (type) {
      case 'PullRequest':
        return state === 'merged' ? Merge : state === 'closed' ? PrClosed : state === 'draft' ? PrDraft : Pr;
      case 'Issue':
        return state === 'completed' ? IssueClosed : state === 'not_planned' ? Skip : Issue;
      case 'Discussion':
        return state === 'closed' ? DiscussionClosed : Discussion;
      case 'Release':
        return Tag;
      case 'Commit':
        return Commit;
      case 'CheckSuite':
      case 'WorkflowRun':
        return Workflow;
      default:
        if (/Alert|Vulnerability|Security/i.test(type)) return Shield;
        return type === 'RepositoryInvitation' ? Alert : Bell;
    }
  });

  const COLORS: Record<SubjectState, string> = {
    open: 'text-open',
    answered: 'text-open',
    merged: 'text-merged',
    completed: 'text-merged',
    closed: 'text-closed',
    draft: 'text-neutral',
    not_planned: 'text-neutral',
    release: 'text-neutral',
  };
  const color = $derived(state ? COLORS[state] : 'text-neutral');
</script>

<span class="flex shrink-0 {color}" title="{typeLabel(type)}{state ? ` (${state.replace('_', ' ')})` : ''}">
  <Icon class="size-4" aria-hidden="true" />
</span>

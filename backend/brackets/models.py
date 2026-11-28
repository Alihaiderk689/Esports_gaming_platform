from django.conf import settings
from django.db import models

from tourny_regist.models import Tournament


class Bracket(models.Model):
    class Format(models.TextChoices):
        SINGLE = 'single', 'Single Elimination'
        DOUBLE = 'double', 'Double Elimination'
        GUARANTEE3 = 'guarantee3', '3-Game Guarantee'
        ROUND_ROBIN = 'round_robin', 'Round Robin'
        SWISS = 'swiss', 'Swiss System'
        GROUP_PLAYOFF = 'group_playoff', 'Group Stage + Playoff'

    tournament = models.OneToOneField(Tournament, related_name='bracket', on_delete=models.CASCADE)
    format = models.CharField(max_length=20, choices=Format.choices, default=Format.SINGLE)
    total_rounds = models.PositiveIntegerField()
    created_at = models.DateTimeField(auto_now_add=True)

    def __str__(self):
        return f'Bracket for {self.tournament_id}'


class Match(models.Model):
    class Status(models.TextChoices):
        PENDING = 'pending', 'Pending'
        READY = 'ready', 'Ready'
        COMPLETED = 'completed', 'Completed'

    class Side(models.TextChoices):
        WINNERS = 'winners', 'Winners'
        LOSERS = 'losers', 'Losers'
        GRAND_FINAL = 'grand_final', 'Grand Final'
        GUARANTEE = 'guarantee', 'Guarantee'
        GROUP = 'group', 'Group'

    bracket = models.ForeignKey(Bracket, related_name='matches', on_delete=models.CASCADE)
    tournament = models.ForeignKey(Tournament, related_name='matches', on_delete=models.CASCADE)
    bracket_side = models.CharField(max_length=15, choices=Side.choices, default=Side.WINNERS)
    group_label = models.CharField(max_length=5, null=True, blank=True)
    round_number = models.PositiveIntegerField()
    position = models.PositiveIntegerField()

    player1 = models.ForeignKey(
        settings.AUTH_USER_MODEL, related_name='matches_as_player1',
        null=True, blank=True, on_delete=models.SET_NULL,
    )
    player2 = models.ForeignKey(
        settings.AUTH_USER_MODEL, related_name='matches_as_player2',
        null=True, blank=True, on_delete=models.SET_NULL,
    )
    winner = models.ForeignKey(
        settings.AUTH_USER_MODEL, related_name='matches_won',
        null=True, blank=True, on_delete=models.SET_NULL,
    )
    score = models.CharField(max_length=50, blank=True)
    status = models.CharField(max_length=10, choices=Status.choices, default=Status.PENDING)

    scheduled_at = models.DateTimeField(null=True, blank=True)
    organizer_notes = models.TextField(blank=True)
    is_forfeit = models.BooleanField(default=False)
    forfeited_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, related_name='matches_forfeited',
        null=True, blank=True, on_delete=models.SET_NULL,
    )

    next_match = models.ForeignKey(
        'self', related_name='previous_matches', null=True, blank=True, on_delete=models.SET_NULL,
    )
    next_match_slot = models.PositiveSmallIntegerField(null=True, blank=True, choices=[(1, 'Player 1'), (2, 'Player 2')])

    loser_next_match = models.ForeignKey(
        'self', related_name='previous_matches_as_loser', null=True, blank=True, on_delete=models.SET_NULL,
    )
    loser_next_match_slot = models.PositiveSmallIntegerField(
        null=True, blank=True, choices=[(1, 'Player 1'), (2, 'Player 2')],
    )

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=['bracket', 'bracket_side', 'round_number', 'position'], name='unique_match_slot',
            ),
        ]
        ordering = ['bracket_side', 'round_number', 'position']

    def __str__(self):
        return f'{self.bracket_side} round {self.round_number} #{self.position} ({self.tournament_id})'


class MatchResultReport(models.Model):
    """One participant's claim about who won their own match.

    Lets the two players settle an ordinary match between themselves instead of every
    result waiting on the organizer: when both reports name the same winner,
    `brackets.services.report_match_result` completes the match through the normal
    `complete_match` path; when they disagree, it files a `core.models.Dispute` and
    leaves the match READY for the organizer to rule on. The organizer's own
    `MatchResultView` stays authoritative throughout and is never gated on these.

    Deliberately not a field (or two) on `Match`: a report is per-reporter, and the
    whole mechanism depends on holding *both* claims at once to compare them — which
    also means the pair of rows is the evidence an organizer reads when ruling on the
    dispute that disagreement raises.

    Both FKs CASCADE rather than SET_NULL (unlike `Dispute.filed_by`, where the record
    outlives its filer): a report is only ever meaningful as "this specific player
    claims this specific player won". With either end nulled it is neither comparable
    to the opposing report nor readable as evidence, and a null `reported_by` would
    quietly void the one-report-per-reporter constraint below. If a participant deletes
    their account mid-event their pending claim goes with it, and the match falls back
    to the organizer deciding it — which is the correct outcome, not a lost record."""
    match = models.ForeignKey(Match, related_name='result_reports', on_delete=models.CASCADE)
    reported_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, related_name='match_result_reports', on_delete=models.CASCADE,
    )
    reported_winner = models.ForeignKey(
        settings.AUTH_USER_MODEL, related_name='match_result_reports_as_winner', on_delete=models.CASCADE,
    )
    score = models.CharField(max_length=50, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            # One standing claim per player per match. A player correcting their own
            # report before their opponent has filed theirs updates this row rather
            # than stacking a second one (see report_match_result).
            models.UniqueConstraint(fields=['match', 'reported_by'], name='unique_match_result_report'),
        ]
        ordering = ['created_at']

    def __str__(self):
        return f'Report by {self.reported_by_id} on match {self.match_id}'

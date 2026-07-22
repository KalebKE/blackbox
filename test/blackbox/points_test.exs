defmodule Blackbox.PointsTest do
  use ExUnit.Case, async: true

  alias Blackbox.Points

  describe "explicit layer" do
    test "**N SP** marker" do
      assert Points.explicit("Work here. **3 SP** done.") == {3.0, :explicit}
    end

    test "**Points:** N marker" do
      assert Points.explicit("**Points:** 5") == {5.0, :explicit}
    end

    test "decimal SP" do
      assert Points.explicit("**1.5 SP**") == {1.5, :explicit}
    end

    test "no marker → nil" do
      assert Points.explicit("no points here") == nil
      assert Points.explicit(nil) == nil
    end
  end

  describe "label layer" do
    test "maps effort labels" do
      assert Points.label("low") == {1.0, :label}
      assert Points.label("small") == {2.0, :label}
      assert Points.label("medium") == {3.0, :label}
      assert Points.label("high") == {5.0, :label}
      assert Points.label("xhigh") == {8.0, :label}
      assert Points.label("XL") == {8.0, :label}
    end

    test "unknown label → nil" do
      assert Points.label("epic") == nil
      assert Points.label(nil) == nil
    end
  end

  describe "estimated layer" do
    test "small diff buckets to 1" do
      assert Points.estimated(%{files_changed: 2, insertions: 40, deletions: 5}) ==
               {1.0, :estimated}
    end

    test "max of the two dimensions wins" do
      # 2 files → 1, but 300 lines → 3 ⇒ 3
      assert Points.estimated(%{files_changed: 2, insertions: 300, deletions: 0}) ==
               {3.0, :estimated}

      # 15 files → 5, 60 lines → 2 ⇒ 5
      assert Points.estimated(%{files_changed: 15, insertions: 60, deletions: 0}) ==
               {5.0, :estimated}
    end

    test "huge diff → 8" do
      assert Points.estimated(%{files_changed: 40, insertions: 5000, deletions: 100}) ==
               {8.0, :estimated}
    end

    test "no deliverable diff → nil" do
      assert Points.estimated(%{files_changed: 0, insertions: 0, deletions: 0}) == nil
      assert Points.estimated(nil) == nil
    end
  end

  describe "resolve precedence" do
    test "explicit beats label beats estimated" do
      input = %{
        body: "**8 SP**",
        label: "low",
        diff: %{files_changed: 1, insertions: 1, deletions: 0}
      }

      assert Points.resolve(input) == {8.0, :explicit}
    end

    test "label beats estimated when no explicit" do
      input = %{
        body: "no marker",
        label: "high",
        diff: %{files_changed: 1, insertions: 1, deletions: 0}
      }

      assert Points.resolve(input) == {5.0, :label}
    end

    test "falls to estimated when only diff present" do
      input = %{diff: %{files_changed: 8, insertions: 400, deletions: 100}}
      assert Points.resolve(input) == {3.0, :estimated}
    end

    test "nil when nothing resolves" do
      assert Points.resolve(%{
               body: "x",
               label: "epic",
               diff: %{files_changed: 0, insertions: 0, deletions: 0}
             }) == nil

      assert Points.resolve(%{}) == nil
    end
  end

  describe "monotonicity property" do
    test "growing a diff never lowers the estimate" do
      # deterministic pseudo-random sequence of increasing diffs
      seeds = for f <- 0..25, l <- [0, 30, 120, 400, 1200, 3000], do: {f, l}

      Enum.each(seeds, fn {f, l} ->
        base = points_of(%{files_changed: f, insertions: l, deletions: 0})
        grown_files = points_of(%{files_changed: f + 1, insertions: l, deletions: 0})
        grown_lines = points_of(%{files_changed: f, insertions: l + 50, deletions: 0})

        assert grown_files >= base, "adding a file lowered points at #{f}f/#{l}l"
        assert grown_lines >= base, "adding lines lowered points at #{f}f/#{l}l"
      end)
    end
  end

  defp points_of(diff) do
    case Points.estimated(diff) do
      {p, :estimated} -> p
      nil -> 0.0
    end
  end
end

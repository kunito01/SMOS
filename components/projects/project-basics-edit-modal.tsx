"use client";

import { useEffect, useState } from "react";
import { ImagePlus, Save, Upload, X } from "lucide-react";
import { useI18n } from "@/components/providers/app-providers";
import { Button } from "@/components/ui/button";
import { ModalPortal } from "@/components/ui/modal-portal";
import { Select } from "@/components/ui/select";
import { projectsApi } from "@/lib/api";
import type { ProjectBasicsInput } from "@/lib/api/projects";
import {
  formatDemoEntityName,
  getProjectGroupDisplayName,
  projectNameKeys,
  translateDomainLabel
} from "@/lib/i18n/domain-labels";
import type { TranslationKey } from "@/lib/i18n/translations";
import type { Company, Project, ProjectGroup } from "@/lib/types";
import { cn } from "@/lib/utils/cn";
import { canonicalDeviceLabel } from "@/lib/utils/device-label";
import { MAX_UPLOAD_IMAGE_BYTES } from "@/lib/utils/image-upload";

type ProjectBasicsEditModalProps = {
  open: boolean;
  project: Project;
  companies: Company[];
  groups: ProjectGroup[];
  t: (key: TranslationKey) => string;
  onClose: () => void;
  onSaved: (project: Project) => void;
};

const maxCoverBytes = MAX_UPLOAD_IMAGE_BYTES;
const allowedCoverTypes = new Set(["image/jpeg", "image/png", "image/webp"]);
const inputClass =
  "min-h-11 w-full rounded-2xl border border-black/[0.08] bg-white px-3 py-2 text-sm font-bold text-ink outline-none transition focus:border-coral focus:ring-4 focus:ring-coral/10";
const fieldLabelClass = "text-xs font-black uppercase text-muted";

export function ProjectBasicsEditModal({
  open,
  project,
  companies,
  groups,
  t,
  onClose,
  onSaved
}: ProjectBasicsEditModalProps) {
  const { language } = useI18n();
  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState(project.description);
  const [coverImage, setCoverImage] = useState(project.coverImage);
  const [companyId, setCompanyId] = useState(project.companyId);
  const [groupId, setGroupId] = useState(project.groupId);
  const [codingDevice, setCodingDevice] = useState(canonicalDeviceLabel(project.codingDevice ?? ""));
  const [deviceOptions, setDeviceOptions] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) {
      return;
    }

    setName(project.name);
    setDescription(project.description);
    setCoverImage(project.coverImage);
    setCompanyId(companies.some((company) => company.id === project.companyId) ? project.companyId : "");
    setGroupId(groups.some((group) => group.id === project.groupId) ? project.groupId : "");
    setCodingDevice(canonicalDeviceLabel(project.codingDevice ?? ""));
    setError("");
    setSaving(false);

    // One shared pool: devices used by projects plus ComfyUI workflow hosts.
    let cancelled = false;
    void projectsApi.listKnownCodingDevices().then((devices) => {
      if (cancelled) {
        return;
      }
      setDeviceOptions(devices);
    });

    return () => {
      cancelled = true;
    };
  }, [companies, groups, open, project]);

  if (!open) {
    return null;
  }

  const handleCoverChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];

    if (!file) {
      return;
    }

    if (!allowedCoverTypes.has(file.type)) {
      setError(t("projectCoverUnsupported"));
      event.target.value = "";
      return;
    }

    if (file.size > maxCoverBytes) {
      setError(t("projectCoverTooLarge"));
      event.target.value = "";
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        setCoverImage(reader.result);
        setError("");
      }
    };
    reader.onerror = () => setError(t("projectCoverUnsupported"));
    reader.readAsDataURL(file);
  };

  const save = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || !name.trim()) {
      return;
    }

    setSaving(true);
    const payload: ProjectBasicsInput = {
      // Keep at most single line breaks so a two-line name stays tidy.
      name: name.replace(/\s*\n\s*/g, "\n").trim(),
      description,
      coverImage,
      ...(companyId && companyId !== project.companyId ? { companyId } : {}),
      groupId,
      codingDevice: canonicalDeviceLabel(codingDevice.trim())
    };
    try {
      const nextProject = await projectsApi.updateProjectBasics(project.id, payload);
      onSaved(nextProject);
      onClose();
    } catch {
      setError(t("projectBasicsSaveError"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalPortal>
      <div
        className="fixed inset-0 z-[90] flex min-h-dvh items-center justify-center overflow-y-auto bg-ink/45 p-3 backdrop-blur-sm sm:p-6"
        role="dialog"
        aria-modal="true"
      >
      <form
        onSubmit={save}
        className="mx-auto flex max-h-[calc(100dvh-1.5rem)] max-w-4xl flex-col overflow-hidden rounded-studio-lg bg-[#f8fbf2] shadow-lift ring-1 ring-black/[0.08] sm:max-h-[calc(100dvh-3rem)]"
      >
        <div className="flex items-start justify-between gap-4 border-b border-black/[0.06] p-4 sm:p-6">
          <div className="min-w-0">
            <p className="text-sm font-black uppercase text-muted">{t("editProjectBasics")}</p>
            <h2 className="mt-1 text-3xl font-black leading-none">{t("projectBasics")}</h2>
            <p className="mt-3 max-w-2xl text-sm font-semibold leading-6 text-muted">
              {t("editProjectBasicsBody")}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="grid size-11 shrink-0 place-items-center rounded-full bg-white text-ink shadow-soft"
            aria-label={t("cancel")}
          >
            <X size={20} />
          </button>
        </div>

        <div className="studio-scroll flex-1 overflow-y-auto p-4 sm:p-6">
          <div className="grid gap-4 lg:grid-cols-[minmax(0,0.62fr)_minmax(280px,0.38fr)]">
            <div className="grid content-start gap-4">
              <label className="grid gap-2">
                <span className={fieldLabelClass}>{t("projectName")}</span>
                <textarea
                  rows={2}
                  className={`${inputClass} resize-none leading-6`}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder={t("projectNamePlaceholder")}
                />
              </label>

              <label className="grid gap-2">
                <span className={fieldLabelClass}>{t("navCompanies")}</span>
                <Select
                  aria-label={t("navCompanies")}
                  className={inputClass}
                  value={companyId}
                  onChange={(event) => setCompanyId(event.target.value)}
                  disabled={!companies.length}
                >
                  <option value="" disabled>{t("chooseCompany")}</option>
                  {companies.map((company) => (
                    <option key={company.id} value={company.id}>
                      {formatDemoEntityName(company.name, company.id, "company", t)}
                    </option>
                  ))}
                </Select>
              </label>

              <div className="grid gap-2">
                <label className="grid gap-2">
                  <span className={fieldLabelClass}>{t("codingDevice")}</span>
                  <input
                    className={inputClass}
                    value={codingDevice}
                    onChange={(event) => setCodingDevice(event.target.value)}
                    placeholder={t("codingDevicePlaceholder")}
                  />
                </label>
                {deviceOptions.length > 0 ? (
                  <div className="flex flex-wrap gap-2">
                    {deviceOptions.map((device) => (
                      <button
                        key={device}
                        type="button"
                        onClick={() => setCodingDevice(device)}
                        className={cn(
                          "min-h-7 rounded-full px-3 text-xs font-black transition",
                          canonicalDeviceLabel(codingDevice.trim()) === device
                            ? "bg-[#112f45] text-white"
                            : "bg-white text-ink ring-1 ring-black/[0.08] hover:bg-[#112f45] hover:text-white"
                        )}
                      >
                        {device}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>

              <label className="grid gap-2">
                <span className={fieldLabelClass}>{t("chooseGroup")}</span>
                <Select
                  className={inputClass}
                  value={groupId}
                  onChange={(event) => setGroupId(event.target.value)}
                >
                  <option value="">{t("unassignedGroup")}</option>
                  {groups.map((group) => (
                    <option key={group.id} value={group.id}>
                      {getProjectGroupDisplayName(group, language, t)}
                    </option>
                  ))}
                </Select>
              </label>

              <label className="grid gap-2">
                <span className={fieldLabelClass}>{t("projectIntro")}</span>
                <textarea
                  className={`${inputClass} min-h-36 resize-none rounded-studio p-4 leading-6`}
                  value={description}
                  onChange={(event) => setDescription(event.target.value)}
                />
              </label>

              <div className="grid gap-2">
                <span className={fieldLabelClass}>{t("projectCoverImage")}</span>
                <input
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  onChange={handleCoverChange}
                  className="hidden"
                  id="project-cover-upload"
                />
                <label
                  htmlFor="project-cover-upload"
                  className="inline-flex min-h-12 cursor-pointer items-center justify-center gap-2 rounded-full bg-ink px-5 text-sm font-black text-white shadow-soft transition hover:-translate-y-0.5"
                >
                  <Upload size={18} />
                  {t("uploadProjectCover")}
                </label>
                <p className="text-xs font-bold leading-5 text-muted">{t("projectCoverUploadHint")}</p>
                {error ? <p className="text-sm font-black text-coral">{error}</p> : null}
              </div>
            </div>

            <div className="rounded-studio bg-white p-3 shadow-soft">
              <p className="mb-3 text-xs font-black uppercase text-muted">{t("projectCoverPreview")}</p>
              <div
                className="flex min-h-72 flex-col justify-end overflow-hidden rounded-studio bg-cover bg-center p-4 text-white"
                style={{ backgroundImage: `linear-gradient(180deg, transparent 38%, rgba(0,0,0,0.58)), url(${coverImage})` }}
              >
                <span className="mb-auto grid size-11 place-items-center rounded-full bg-white/20 text-white backdrop-blur">
                  <ImagePlus size={20} />
                </span>
                <p className="text-sm font-bold text-white/80">{t("projectCoverPreview")}</p>
                <h3 className="mt-1 text-2xl font-black leading-none">
                  {name
                    ? formatDemoEntityName(
                        translateDomainLabel(name, projectNameKeys, t),
                        project.id,
                        "project",
                        t,
                        project.isExample
                      )
                    : t("projectName")}
                </h3>
              </div>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-3 border-t border-black/[0.06] p-4 sm:p-6">
          <Button type="button" variant="ghost" size="md" onClick={onClose}>
            <X size={17} />
            {t("cancel")}
          </Button>
          <Button type="submit" size="md" disabled={saving || !name.trim()}>
            <Save size={17} />
            {saving ? t("loading") : t("saveProjectBasics")}
          </Button>
        </div>
      </form>
    </div>
    </ModalPortal>
  );
}
